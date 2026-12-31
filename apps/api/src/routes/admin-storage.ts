/**
 * @blasti/api — Storage Manager Routes (SUPER_ADMIN only)
 *
 * Backs the admin sidebar "Database and Storage Management → Storage Manager"
 * page. The cloud API's central file store lives under STORAGE_ROOT
 * (apps/api/src/lib/storage.ts): one folder per category ("bucket"),
 * month-split inside each bucket, PLUS arbitrary admin-created folders at any
 * level (generalized folder model — see FOLDER MODEL below):
 *
 *   <STORAGE_ROOT>/
 *     avatar/<yyyy>/<mm>/<ts>-<rand8>.<ext>     → user profile pictures
 *     logo/<yyyy>/<mm>/...                      → agency logos & covers
 *     receipt/<yyyy>/<mm>/...                   → payment receipts / invoices
 *     document/<yyyy>/<mm>/...                  → documents (pdf, docs, ...)
 *     general/<yyyy>/<mm>/...                   → general uploads
 *   app-binary/<name>                         → desktop-synced app binaries
 *     app-versions/                            → app version downloads
 *       desktop/installer/<name>               → desktop installers (exe/dmg/deb…)
 *       desktop/patch/<name>                   → desktop release patches
 *       desktop/ref/<name>                     → asar/outref refs + blockmaps
 *       mobile/release/apk|ipa/<name>          → release APKs / iOS artifacts
 *       mobile/debug/apk/<name>                → debug-keystore APKs
 *       mobile/play-store/aab/<name>           → Play-upload bundles (AAB)
 *       mobile/<release|debug>/patch/<name>    → android delta patches
 *                                                (0.6.147 type-aware layout;
 *                                                 legacy group-flat + flat keys
 *                                                 keep resolving)
 *     <any folder>/...                          → admin-managed folders
 *
 * Endpoints (every route requires SUPER_ADMIN):
 *
 *   GET    /overview              → disk usage at STORAGE_ROOT + totals +
 *                                   per-category breakdown + integrity counts
 *   GET    /browse?path=...       → GENERIC folder listing — `path` is a
 *                                   folder path relative to STORAGE_ROOT
 *                                   ('' = root; legacy `?bucket=<name>` alias
 *                                   kept): subfolders with recursive
 *                                   file/byte/subfolder aggregates + the
 *                                   folder's own files
 *   GET    /folders               → every FOLDER path in the tree (sorted,
 *                                   root '' included) — move/upload target
 *                                   pickers
 *   POST   /folder {path,name}    → create a subfolder of `path` ('' = new
 *                                   top-level bucket); 409 when it exists
 *   POST   /upload                → multipart/form-data: `path` (target
 *                                   folder, must exist) + 1..n `files`;
 *                                   filename sanitized, auto-suffix
 *                                   name-1.ext on conflict (never
 *                                   overwrites); FileAsset rows created for
 *                                   non-system buckets; 413 over 512MB/file
 *   POST   /move {storagePath,targetFolder}
 *                                 → move a file to another EXISTING folder
 *                                   (cross-bucket allowed, no overwrite);
 *                                   FileAsset + AppVersion rows repointed —
 *                                   moving an installer OUT of the
 *                                   app-versions bucket deactivates it
 *   GET    /file?path=...         → single file detail (disk stat + FileAsset
 *                                   DB record + public URL)
 *   GET    /download?path=...     → per-file ADMIN download (Task 2-c-2):
 *                                   streamed attachment (createReadStream,
 *                                   Content-Length from stat, Accept-Ranges +
 *                                   single-range 206, 416 on bad range, weak
 *                                   ETag + 304, Content-Disposition:
 *                                   attachment with RFC 5987 filename*)
 *   POST   /download-batch {paths,name}
 *                                 → MULTI-SELECT batch download (0.6.147):
 *                                   streams ONE zip archive of the selected
 *                                   files (stored level 0 — artifacts are
 *                                   already-compressed binaries, double
 *                                   compression would burn the 2-core CPU).
 *                                   Per-path validation — one bad path fails
 *                                   the whole request with its key in the
 *                                   error (the UI never offers invalid rows).
 *   GET    /flat?bucket=...       → recursive flat listing of one bucket
 *   DELETE /file                  → delete a file by storagePath (disk unlink +
 *                                   FileAsset tombstone, mirrors upload.ts;
 *                                   invalidates the 'app-versions' cache tag)
 *   POST   /rename {storagePath,newName}
 *                                 → in-place rename (FileAsset + AppVersion
 *                                   rows repointed)
 *   POST   /delete-batch {paths}  → MULTI-SELECT batch delete — mixed input:
 *                                   files AND folders (folders recursively,
 *                                   whole subtree + FileAsset tombstones by
 *                                   prefix + published-installers cascade).
 *                                   Per-item results — one bad path never
 *                                   fails the whole batch; paths inside a
 *                                   selected folder are covered by it.
 *   POST   /move-batch {paths,targetFolder}
 *                                 → MULTI-SELECT batch move — mixed input:
 *                                   files AND folders (folder subtrees travel
 *                                   together; descendant FileAsset +
 *                                   AppVersion rows repointed by prefix).
 *                                   Per-item results (409 name conflicts and
 *                                   no-op same-folder moves are reported per
 *                                   item instead of failing the batch).
 *
 * FOLDER MODEL (generalized — arbitrary depth within limits)
 *   - FOLDER_NAME_RE /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/ validates every
 *     FOLDER segment ('..' anywhere and the exact names '.' / '..' are
 *     rejected). It is a strict SUPERSET of SAFE_TYPE_RE (legacy buckets),
 *     YEAR_RE (4 digits), MONTH_RE (2 digits) and GROUP_NAME_RE
 *     (lowercase+dash), so every legacy layout keeps validating unchanged —
 *     while arbitrary folder names ("general-test", "sub folder", "2025")
 *     are accepted too.
 *   - FILE paths: 2..6 segments (bucket + up to 4 folder levels + filename).
 *     FOLDER paths: up to 5 segments (bucket + up to 4 levels). The tree
 *     walk covers the same depth. Files always live inside a bucket — the
 *     STORAGE_ROOT itself holds folders only.
 *
 * SAFETY MODEL
 *   - Every route requires SUPER_ADMIN (requireAdmin) + authErrorResponse.
 *   - Every path is resolved through resolveManagerPath (files) /
 *     resolveManagerFolderPath (folders) below — traversal-hardened
 *     (segments validated, result must stay inside STORAGE_ROOT) but WITHOUT
 *     the strict canonical-filename guard of lib/storage.ts, so the manager
 *     can also inspect/delete stray or legacy files that were written to
 *     disk outside the upload pipeline.
 *   - Deletes ONLY touch files inside STORAGE_ROOT and tombstone (never
 *     hard-delete) the FileAsset row, so desktop sync converges cleanly.
 */

import { Hono } from 'hono'
import fs from 'fs'
import path from 'path'
import { Readable } from 'stream'
import { randomUUID } from 'crypto'
import { ZipArchive } from 'archiver'
import { db } from '@blasti/db'
import { requireAdmin, authErrorResponse } from '../lib/auth'
import { invalidateResponseCacheTag } from '../lib/response-cache'
import {
  STORAGE_ROOT,
  publicFilePathForStoragePath,
} from '../lib/storage'

const app = new Hono()

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Filesystem entries of STORAGE_ROOT (top-level categories). Cached 30s. */
let dirCache: { at: number; dirs: string[] } | null = null
const DIR_CACHE_MS = 30_000

async function listStorageDirs(): Promise<string[]> {
  if (dirCache && Date.now() - dirCache.at < DIR_CACHE_MS) return dirCache.dirs
  let dirs: string[] = []
  try {
    const entries = await fs.promises.readdir(STORAGE_ROOT, { withFileTypes: true })
    dirs = entries
      .filter((e) => e.isDirectory() && isValidBucketSegment(e.name))
      .map((e) => e.name)
      .sort()
  } catch {
    dirs = []
  }
  dirCache = { at: Date.now(), dirs }
  return dirs
}

/** Categories that belong to the SYSTEM, not user buckets (no FileAsset rows). */
const SYSTEM_DIRS = new Set(['app-versions'])

const YEAR_RE = /^\d{4}$/
const MONTH_RE = /^(0[1-9]|1[0-2])$/

/** Sensitive filenames/folders that must never be exposed via Storage Manager. */
const SENSITIVE_NAME_RE = /^(?:\.env(?:\..+)?|secrets?|signing|credentials?\.json|blasti-release-signing\.json|\.android-env\.json|signing-master\.key)$|\.(?:jks|keystore|pem|key|p12|pfx)$/i

function isSensitiveSegment(seg: string): boolean {
  return SENSITIVE_NAME_RE.test(seg)
}

/**
 * GENERIC folder-segment rule for the storage manager tree. Allows leading `_`
 * so non-sensitive internal folders (e.g. `logs/_analysis`, `logs/_daily`,
 * `logs/_transactions`, `logs/_monitoring`) are fully browsable, while
 * rejecting traversal (`..`) and sensitive secret/signing paths.
 */
const FOLDER_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._ -]{0,63}$/

function isValidFolderSegment(seg: string): boolean {
  if (seg === '.' || seg === '..' || seg.includes('..')) return false
  if (isSensitiveSegment(seg)) return false
  return FOLDER_NAME_RE.test(seg)
}

/** First path segment (the bucket): system dirs, or any valid folder name. */
function isValidBucketSegment(seg: string): boolean {
  if (isSensitiveSegment(seg)) return false
  return SYSTEM_DIRS.has(seg) || isValidFolderSegment(seg)
}

/** Max folder segments of a FILE path including the bucket (bumped 5→8 for deep log/backup trees). */
const MAX_PATH_DEPTH = 8

interface WalkedFile {
  rel: string // relative path from STORAGE_ROOT, POSIX separators
  bucket: string
  yyyy: string
  mm: string // '' for flat files
  name: string
  size: number
  mtimeMs: number
}

/**
 * Recursively walk ONE bucket up to MAX_PATH_DEPTH-1 folder levels below the
 * bucket root. Generic: every subdirectory is visited regardless of its name.
 * Location classification keeps the legacy layout where it still matches —
 * bucket/<yyyy>/<mm>/<name> keeps yyyy+mm, system-bucket group folders keep
 * yyyy=<group> and mm=''; any other file reports yyyy = its second path
 * segment (or '' when it sits directly in the bucket) and mm=''.
 */
async function walkBucket(
  bucket: string,
  bucketDir: string,
): Promise<{ files: WalkedFile[]; errors: number }> {
  const files: WalkedFile[] = []
  let errors = 0
  const walk = async (dir: string, segs: string[], depth: number): Promise<void> => {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      errors++
      return
    }
    const fileEntries = entries.filter((e) => e.isFile() && !isSensitiveSegment(e.name))
    const statted = await Promise.all(
      fileEntries.map(async (f) => {
        try {
          const st = await fs.promises.stat(path.join(dir, f.name))
          const yyyy = segs[0] ?? ''
          const mm =
            segs.length >= 2 && YEAR_RE.test(segs[0]) && MONTH_RE.test(segs[1]) ? segs[1] : ''
          return {
            rel: [bucket, ...segs, f.name].join('/'),
            bucket,
            yyyy,
            mm,
            name: f.name,
            size: st.size,
            mtimeMs: st.mtimeMs,
          } satisfies WalkedFile
        } catch {
          errors++
          return null
        }
      }),
    )
    for (const item of statted) {
      if (item) files.push(item)
    }
    if (depth >= MAX_PATH_DEPTH) return
    const subDirs = entries.filter((e) => e.isDirectory() && isValidFolderSegment(e.name))
    await Promise.all(
      subDirs.map((d) => walk(path.join(dir, d.name), [...segs, d.name], depth + 1)),
    )
  }
  await walk(bucketDir, [], 1)
  return { files, errors }
}

/**
 * Walk the whole storage tree once. Returns every regular file grouped with
 * its parsed location. Works for the legacy bucket/yyyy/mm layout AND for
 * arbitrary admin-created folder trees alike.
 */
async function walkStorage(): Promise<{ files: WalkedFile[]; errors: number }> {
  const dirs = await listStorageDirs()
  const results = await Promise.all(
    dirs.map((bucket) => walkBucket(bucket, path.join(STORAGE_ROOT, bucket))),
  )
  const files: WalkedFile[] = []
  let errors = 0
  for (const res of results) {
    files.push(...res.files)
    errors += res.errors
  }
  return { files, errors }
}

interface DiskInfo {
  totalGb: number
  freeGb: number
  usedGb: number
  usagePct: number
}

function statfsAsync(dir: string): Promise<{ blocks: number; bsize: number; bavail: number } | null> {
  return new Promise((resolve) => {
    const anyFs = fs as unknown as {
      statfs?: (p: string, cb: (err: unknown, s: Record<string, number>) => void) => void
    }
    if (typeof anyFs.statfs !== 'function') return resolve(null)
    try {
      anyFs.statfs(dir, (err, s) => {
        if (err || !s || !s.blocks) return resolve(null)
        resolve({ blocks: s.blocks, bsize: s.bsize, bavail: s.bavail })
      })
    } catch {
      resolve(null)
    }
  })
}

async function getDiskUsage(dir: string): Promise<DiskInfo | null> {
  const s = await statfsAsync(dir)
  if (!s) return null
  const totalBytes = s.blocks * s.bsize
  const freeBytes = s.bavail * s.bsize
  const gb = (b: number) => Math.round((b / (1024 * 1024 * 1024)) * 100) / 100
  const usedBytes = Math.max(0, totalBytes - freeBytes)
  return {
    totalGb: gb(totalBytes),
    freeGb: gb(freeBytes),
    usedGb: gb(usedBytes),
    usagePct: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
  }
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await fs.promises.stat(p)
    return st.isFile()
  } catch {
    return false
  }
}

/** Track FileAsset rows in a Map for O(1) membership checks. */
interface TrackedAsset {
  id: string
  size: number
  url: string
  ownerId: string | null
  agencyId: string | null
  createdAt: Date
}
async function loadTrackedMap(): Promise<Map<string, TrackedAsset>> {
  const rows = await db.fileAsset.findMany({
    where: { deletedAt: null },
    select: { id: true, storagePath: true, size: true, url: true, ownerId: true, agencyId: true, createdAt: true },
  })
  const map = new Map<string, TrackedAsset>()
  for (const r of rows) map.set(r.storagePath.replace(/\\/g, '/'), r)
  return map
}

// ─── GET /overview ──────────────────────────────────────────────────────────

app.get('/overview', async (c) => {
  try {
    await requireAdmin(c)
    const [disk, walk, tracked] = await Promise.all([getDiskUsage(STORAGE_ROOT), walkStorage(), loadTrackedMap()])
    const dirs = await listStorageDirs()

    interface Category {
      bucket: string
      files: number
      bytes: number
      dbCount: number
      dbBytes: number
      orphans: number
      missing: number
      lastModifiedMs: number | null
      system: boolean
    }
    const byCategory = new Map<string, Category>()
    const ensure = (bucket: string): Category => {
      let cat = byCategory.get(bucket)
      if (!cat) {
        cat = { bucket, files: 0, bytes: 0, dbCount: 0, dbBytes: 0, orphans: 0, missing: 0, lastModifiedMs: null, system: SYSTEM_DIRS.has(bucket) }
        byCategory.set(bucket, cat)
      }
      return cat
    }
    for (const d of dirs) ensure(d)

    const diskSet = new Set<string>()
    for (const f of walk.files) {
      diskSet.add(f.rel)
      const cat = ensure(f.bucket)
      cat.files++
      cat.bytes += f.size
      if (cat.lastModifiedMs === null || f.mtimeMs > cat.lastModifiedMs) cat.lastModifiedMs = f.mtimeMs
      if (!cat.system) {
        if (tracked.has(f.rel)) {
          cat.dbCount++
          cat.dbBytes += tracked.get(f.rel)!.size
        } else {
          cat.orphans++
        }
      }
    }
    // DB rows with no file on disk (excluding system dirs, which never had rows)
    for (const [storagePath] of tracked) {
      const bucket = storagePath.split('/')[0]
      if (SYSTEM_DIRS.has(bucket)) continue
      const cat = ensure(bucket)
      if (!diskSet.has(storagePath)) cat.missing++
    }

    const categories = [...byCategory.values()].sort((a, b) => b.bytes - a.bytes)
    const totals = categories.reduce(
      (acc, cat) => ({
        files: acc.files + cat.files,
        bytes: acc.bytes + cat.bytes,
        dbTracked: acc.dbTracked + cat.dbCount,
        orphans: acc.orphans + cat.orphans,
        missing: acc.missing + cat.missing,
      }),
      { files: 0, bytes: 0, dbTracked: 0, orphans: 0, missing: 0 },
    )

    return c.json({
      storageRoot: STORAGE_ROOT,
      disk,
      totals: { ...totals, categories: categories.length, walkErrors: walk.errors },
      categories,
    })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /browse?path=... — GENERIC folder listing ──────────────────────────
//
// `path` is a FOLDER path relative to STORAGE_ROOT ('' = root). The legacy
// `?bucket=<name>` query parameter is kept as an alias for `path=<name>` so
// nothing breaks mid-migration. The response works for EVERY level of the
// tree (root buckets, arbitrary subfolders, month folders — all one shape):
//
//   { path, name,
//     folders: [{ name, path, files, bytes, folders }],  // recursive aggregates
//     files:   [{ name, storagePath, size, mtimeMs, url, tracked }],
//     totals:  { files, bytes } }
//
// Folder aggregates use a recursive readdir+stat pass per subfolder (scale
// is small — this is an admin tool).

interface BrowseFolderRow {
  name: string
  path: string
  files: number
  bytes: number
  folders: number
}

interface BrowseFileRow {
  name: string
  storagePath: string
  size: number
  mtimeMs: number
  url: string | null
  tracked: boolean
}

/** Max recursion for aggregate counting (defensive — real trees are shallow). */
const AGG_MAX_DEPTH = 8

async function aggregateDir(dir: string): Promise<{ files: number; bytes: number; folders: number }> {
  const agg = { files: 0, bytes: 0, folders: 0 }
  const visit = async (d: string, depth: number): Promise<void> => {
    if (depth > AGG_MAX_DEPTH) return
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    const fileEntries = entries.filter((e) => e.isFile() && !isSensitiveSegment(e.name))
    const dirEntries = entries.filter((e) => e.isDirectory() && isValidFolderSegment(e.name))
    agg.folders += dirEntries.length
    const sizes = await Promise.all(
      fileEntries.map(async (e) => {
        try {
          const st = await fs.promises.stat(path.join(d, e.name))
          return st.size
        } catch {
          return null
        }
      }),
    )
    for (const sz of sizes) {
      if (sz !== null) {
        agg.files++
        agg.bytes += sz
      }
    }
    await Promise.all(dirEntries.map((e) => visit(path.join(d, e.name), depth + 1)))
  }
  await visit(dir, 0)
  return agg
}

app.get('/browse', async (c) => {
  try {
    await requireAdmin(c)
    // New contract: ?path=<folder-relative-to-STORAGE_ROOT> ('' = root).
    // Legacy alias: ?bucket=<name> ≡ path=<name>.
    let rawPath = c.req.query('path') ?? ''
    const legacyBucket = c.req.query('bucket') || ''
    if (!rawPath && legacyBucket) rawPath = legacyBucket

    const normalizedRel = rawPath.replace(/\\/g, '/').replace(/\/+$/, '')
    const parts = normalizedRel.split('/').filter(Boolean)
    if (parts.length > MAX_PATH_DEPTH) return c.json({ success: false, error: 'Invalid path' }, 400)
    if (parts.length && !isValidBucketSegment(parts[0])) {
      return c.json({ success: false, error: 'Invalid path' }, 400)
    }
    if (!parts.slice(1).every(isValidFolderSegment)) {
      return c.json({ success: false, error: 'Invalid path' }, 400)
    }

    const folderAbs = path.resolve(path.join(STORAGE_ROOT, ...parts))
    if (!insideRoot(folderAbs)) return c.json({ success: false, error: 'Invalid path' }, 400)
    try {
      const st = await fs.promises.stat(folderAbs)
      if (!st.isDirectory()) return c.json({ success: false, error: 'Folder not found' }, 404)
    } catch {
      return c.json({ success: false, error: 'Folder not found' }, 404)
    }

    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(folderAbs, { withFileTypes: true })
    } catch {
      return c.json({ success: false, error: 'Folder not found' }, 404)
    }

    // Subfolders (any level) with recursive aggregates — run in parallel for fast browsing.
    const dirEntries = entries
      .filter((x) => x.isDirectory() && isValidFolderSegment(x.name))
      .sort((a, b) => a.name.localeCompare(b.name))
    const folders: BrowseFolderRow[] = await Promise.all(
      dirEntries.map(async (e) => {
        const childRel = parts.length ? `${normalizedRel}/${e.name}` : e.name
        const agg = await aggregateDir(path.join(folderAbs, e.name))
        return { name: e.name, path: childRel, files: agg.files, bytes: agg.bytes, folders: agg.folders }
      }),
    )

    // The folder's own non-sensitive files — stat concurrently.
    const tracked = await loadTrackedMap()
    const fileEntries = entries.filter((x) => x.isFile() && !isSensitiveSegment(x.name))
    const fileRows = await Promise.all(
      fileEntries.map(async (e): Promise<BrowseFileRow | null> => {
        try {
          const st = await fs.promises.stat(path.join(folderAbs, e.name))
          const rel = parts.length ? `${normalizedRel}/${e.name}` : e.name
          return {
            name: e.name,
            storagePath: rel,
            size: st.size,
            mtimeMs: st.mtimeMs,
            url: publicFilePathForStoragePath(rel),
            tracked: tracked.has(rel),
          }
        } catch {
          return null
        }
      }),
    )
    const files: BrowseFileRow[] = fileRows
      .filter((r): r is BrowseFileRow => r !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)

    const totals = {
      files: files.length + folders.reduce((n, f) => n + f.files, 0),
      bytes: files.reduce((n, f) => n + f.size, 0) + folders.reduce((n, f) => n + f.bytes, 0),
    }

    return c.json({
      path: normalizedRel,
      name: parts.length ? parts[parts.length - 1] : '',
      folders,
      files,
      totals,
    })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /folders — every FOLDER path in the tree ───────────────────────────
//
// Feeds the move/upload target pickers in the manager UI: dirs only,
// recursive (same depth cap as the walk), sorted, root '' included.

async function listAllFolderPaths(): Promise<string[]> {
  const out: string[] = ['']
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (depth >= MAX_PATH_DEPTH) return
    const dir = rel ? path.join(STORAGE_ROOT, rel) : STORAGE_ROOT
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const subdirs = entries.filter((x) => x.isDirectory() && (rel ? isValidFolderSegment(x.name) : isValidBucketSegment(x.name)))
    subdirs.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of subdirs) {
      const child = rel ? `${rel}/${e.name}` : e.name
      out.push(child)
      await walk(child, depth + 1)
    }
  }
  await walk('', 0)
  out.sort((a, b) => a.localeCompare(b))
  return out
}

app.get('/folders', async (c) => {
  try {
    await requireAdmin(c)
    const folders = await listAllFolderPaths()
    return c.json({ folders })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── POST /folder { path, name } — create a subfolder ───────────────────────
//
// `path` = existing parent folder ('' = STORAGE_ROOT root → creates a new
// top-level bucket). `name` is validated with FOLDER_NAME_RE; every segment
// of `path` is re-validated; 409 when the target already exists. The 30s
// top-level dir cache is invalidated so /overview sees a new bucket at once.

app.post('/folder', async (c) => {
  try {
    await requireAdmin(c)
    let body: { path?: string; name?: string } = {}
    try {
      body = await c.req.json()
    } catch { /* empty body */ }
    const parentRel = (body.path ?? '').replace(/\\/g, '/').replace(/\/+$/, '').trim()
    const name = (body.name || '').trim()
    if (!isValidFolderSegment(name)) {
      return c.json({ success: false, error: 'Invalid folder name' }, 400)
    }

    const parentParts = parentRel.split('/').filter(Boolean)
    // parent + name must stay within MAX_PATH_DEPTH folder segments.
    if (parentParts.length > MAX_PATH_DEPTH - 1) {
      return c.json({ success: false, error: 'Path too deep' }, 400)
    }
    if (parentParts.length && !isValidBucketSegment(parentParts[0])) {
      return c.json({ success: false, error: 'Invalid path' }, 400)
    }
    if (!parentParts.slice(1).every(isValidFolderSegment)) {
      return c.json({ success: false, error: 'Invalid path' }, 400)
    }

    const parentAbs = path.resolve(path.join(STORAGE_ROOT, ...parentParts))
    if (!insideRoot(parentAbs)) return c.json({ success: false, error: 'Invalid path' }, 400)
    // Root ('') always exists; a deeper parent must exist on disk.
    if (parentParts.length) {
      try {
        const st = await fs.promises.stat(parentAbs)
        if (!st.isDirectory()) return c.json({ success: false, error: 'Parent folder not found' }, 404)
      } catch {
        return c.json({ success: false, error: 'Parent folder not found' }, 404)
      }
    }

    const targetAbs = path.join(parentAbs, name)
    try {
      const st = await fs.promises.stat(targetAbs)
      if (st.isDirectory() || st.isFile()) {
        return c.json({ success: false, error: 'Folder already exists' }, 409)
      }
    } catch { /* does not exist — proceed */ }

    await fs.promises.mkdir(targetAbs, { recursive: true })

    // A new top-level bucket may have appeared — drop the 30s dir cache.
    dirCache = null

    return c.json({ success: true, path: [...parentParts, name].join('/') })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── POST /upload — multipart upload into an EXISTING folder ────────────────
//
// multipart/form-data: `path` (target folder, must exist — the root '' is
// rejected: files always live inside a bucket) + one or more `files`.
// Per file: the client filename is sanitized to MANAGER_FILENAME_RE (bad
// chars → '_', dot-leading/empty → 'file' prefix); on conflict an automatic
// suffix name-1.ext, name-2.ext ... is applied (NEVER overwrites). Non-system
// buckets get a FileAsset row (srv-<uuid> device id, original client name).
// A single file over 512MB → 413.

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024

/** Client filename → safe MANAGER_FILENAME_RE name (never empty, no '..', non-sensitive). */
function sanitizeUploadName(raw: string): string {
  let name = (raw || '').split(/[\\/]/).pop() || ''
  name = name.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/\.\.+/g, '_')
  if (!/^[A-Za-z0-9]/.test(name)) name = `file${name}`
  if (name.length > 120) name = name.slice(0, 120)
  if (!MANAGER_FILENAME_RE.test(name)) name = `file-${Date.now()}`
  if (isSensitiveSegment(name)) name = `${name}.blocked`
  return name
}

/** Target path with an automatic -1/-2/... suffix when the name is taken. */
async function uniqueUploadTarget(dirAbs: string, name: string): Promise<{ abs: string; finalName: string }> {
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let candidate = name
  let n = 1
  // fileExists() tests for FILES; a DIRECTORY with the same name is left to
  // the write failing below (surface as a skipped entry, never an overwrite).
  while (await fileExists(path.join(dirAbs, candidate))) {
    candidate = `${base}-${n}${ext}`
    n++
  }
  return { abs: path.join(dirAbs, candidate), finalName: candidate }
}

app.post('/upload', async (c) => {
  try {
    await requireAdmin(c)
    let formData: FormData
    try {
      formData = await c.req.formData()
    } catch {
      return c.json({ success: false, error: 'multipart/form-data body required' }, 400)
    }

    const folderRaw = String(formData.get('path') ?? '').replace(/\\/g, '/').replace(/\/+$/, '').trim()
    if (!folderRaw) {
      return c.json({ success: false, error: 'Files must live inside a bucket — choose a target folder' }, 400)
    }
    const folderParts = folderRaw.split('/').filter(Boolean)
    if (folderParts.length > MAX_PATH_DEPTH || !isValidBucketSegment(folderParts[0]) || !folderParts.slice(1).every(isValidFolderSegment)) {
      return c.json({ success: false, error: 'Invalid path' }, 400)
    }
    const folderAbs = path.resolve(path.join(STORAGE_ROOT, ...folderParts))
    if (!insideRoot(folderAbs)) return c.json({ success: false, error: 'Invalid path' }, 400)
    try {
      const st = await fs.promises.stat(folderAbs)
      if (!st.isDirectory()) return c.json({ success: false, error: 'Target folder not found' }, 404)
    } catch {
      return c.json({ success: false, error: 'Target folder not found' }, 404)
    }

    // Collect the uploaded blobs (plain string fields are ignored). typeof
    // narrowing keeps this independent of which File declaration wins.
    const inputFiles: File[] = []
    for (const entry of formData.getAll('files')) {
      if (typeof entry === 'string') continue
      inputFiles.push(entry)
    }
    if (inputFiles.length === 0) {
      return c.json({ success: false, error: 'No files provided' }, 400)
    }
    // Reject oversized uploads up-front with a clear 413 (nothing is written).
    for (const file of inputFiles) {
      if (file.size > MAX_UPLOAD_BYTES) {
        return c.json({ success: false, error: `File "${file.name}" exceeds the 512MB upload limit` }, 413)
      }
    }

    const bucket = folderParts[0]
    const isSystem = SYSTEM_DIRS.has(bucket)
    const uploaded: { name: string; storagePath: string; size: number; url: string | null; tracked: boolean }[] = []
    const skipped: { name: string; reason: string }[] = []

    for (const file of inputFiles) {
      try {
        const safeName = sanitizeUploadName(file.name)
        const { abs, finalName } = await uniqueUploadTarget(folderAbs, safeName)
        const buf = Buffer.from(await file.arrayBuffer())
        await fs.promises.writeFile(abs, buf)
        const rel = [...folderParts, finalName].join('/')
        // Track non-system buckets in FileAsset (system dirs never have rows).
        if (!isSystem) {
          try {
            await db.fileAsset.create({
              data: {
                deviceFileId: `srv-${randomUUID()}`,
                bucket,
                storagePath: rel,
                originalName: file.name || finalName,
                mimeType: file.type || downloadMime(finalName),
                size: buf.length,
                url: publicFilePathForStoragePath(rel) ?? '',
              },
            })
          } catch { /* row is best-effort — the file is on disk regardless */ }
        }
        uploaded.push({ name: finalName, storagePath: rel, size: buf.length, url: publicFilePathForStoragePath(rel), tracked: !isSystem })
      } catch {
        skipped.push({ name: file.name || 'file', reason: 'Could not be written' })
      }
    }

    return c.json({ success: true, uploaded, skipped })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

function insideRoot(resolved: string): boolean {
  const root = path.resolve(STORAGE_ROOT)
  return resolved === root || resolved.startsWith(root + path.sep)
}

/**
 * Manager-scoped resolver: like lib/storage.resolveRelativeStoragePath but
 * accepts ANY safe filename (stray/legacy/system files included) instead of
 * only the canonical <ts13>-<hex8>.<ext> shape. Every path segment is
 * validated and the resolved absolute path MUST stay inside STORAGE_ROOT —
 * traversal protection is never relaxed.
 *
 * GENERIC FOLDER MODEL: 2..6 segments (bucket + up to 4 folder levels +
 * filename). The bucket is a known system dir or any FOLDER_NAME_RE name
 * (a superset of SAFE_TYPE_RE); intermediate segments use FOLDER_NAME_RE —
 * a superset of YEAR_RE / MONTH_RE / GROUP_NAME_RE, so legacy
 * bucket/yyyy/mm/group layouts keep resolving unchanged.
 */
const MANAGER_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/
function resolveManagerPath(storagePath: string): string | null {
  const normalized = storagePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length < 2 || parts.length > MAX_PATH_DEPTH + 1) return null
  const [bucket, ...rest] = parts
  if (!isValidBucketSegment(bucket)) return null
  if (rest.some((p) => p === '.' || p === '..')) return null
  const file = rest[rest.length - 1]
  if (isSensitiveSegment(file)) return null
  if (!MANAGER_FILENAME_RE.test(file) || file.includes('..')) return null
  for (const seg of rest.slice(0, -1)) {
    // Any folder level (year/month/group names still pass — superset rule)
    if (!isValidFolderSegment(seg)) return null
  }
  const resolved = path.resolve(path.join(STORAGE_ROOT, ...parts))
  return insideRoot(resolved) ? resolved : null
}

/**
 * FOLDER-path resolver (no file tail): '' resolves to STORAGE_ROOT itself,
 * otherwise 1..MAX_PATH_DEPTH segments with the same per-segment rules.
 */
function resolveManagerFolderPath(folderPath: string): string | null {
  const normalized = folderPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length === 0) return path.resolve(STORAGE_ROOT)
  if (parts.length > MAX_PATH_DEPTH) return null
  if (!isValidBucketSegment(parts[0])) return null
  if (!parts.slice(1).every(isValidFolderSegment)) return null
  const resolved = path.resolve(path.join(STORAGE_ROOT, ...parts))
  return insideRoot(resolved) ? resolved : null
}

// ─── GET /file?path=... ─────────────────────────────────────────────────────

app.get('/file', async (c) => {
  try {
    await requireAdmin(c)
    const storagePath = c.req.query('path') || ''
    const abs = resolveManagerPath(storagePath)
    if (!abs) return c.json({ success: false, error: 'Invalid storage path' }, 400)
    const st = await fs.promises.stat(abs).catch(() => null)
    if (!st || !st.isFile()) return c.json({ success: false, error: 'File not found on disk' }, 404)
    const row = await db.fileAsset.findFirst({ where: { storagePath } })
    return c.json({
      storagePath,
      url: publicFilePathForStoragePath(storagePath),
      disk: { size: st.size, mtimeMs: st.mtimeMs, createdAtMs: st.birthtimeMs },
      db: row
        ? { id: row.id, deviceFileId: row.deviceFileId, bucket: row.bucket, originalName: row.originalName, mimeType: row.mimeType, size: row.size, checksum: row.checksum, url: row.url, ownerId: row.ownerId, agencyId: row.agencyId, syncState: row.syncState, createdAt: row.createdAt, deletedAt: row.deletedAt }
        : null,
    })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /download?path=... — stream a file as an attachment (SUPER_ADMIN) ──
//
// Manager counterpart of the public /api/upload/file/* capability URLs: the
// public route serves Content-Disposition: INLINE (previews must open in the
// browser), while admins explicitly asked for a forced DOWNLOAD per file.
// Streaming pattern mirrors app-versions.ts /:id/download:
//   • fs.createReadStream → Web ReadableStream (constant ~64KB chunks — a
//     155 MB installer never buffers in RAM),
//   • Content-Length from stat, Accept-Ranges + single-range 206 (resumable),
//   • weak ETag (size+mtime) + 304 support,
//   • Content-Disposition: attachment; RFC 5987 filename* for unicode names.
// Auth: requireAdmin (same as every other /api/admin/storage route). Browsers
// follow plain <a href> links with the session cookie; native shells download
// via fetch + Bearer (both are accepted by requireAdmin).

// ─── MUTATION CORES ─────────────────────────────────────────────────────────
// One implementation shared by the single-item endpoints (DELETE /file,
// POST /move) AND the multi-select batch endpoints (POST /delete-batch,
// POST /move-batch) so selecting one vs many behaves IDENTICALLY. Cores
// return plain result objects — the endpoints wrap them into HTTP responses.

interface CoreResult {
  ok: boolean
  status: number // HTTP status the caller should use when !ok
  error?: string
  payload?: Record<string, unknown>
}

/** Delete ONE managed file — exact logic of the original DELETE /file. */
async function deleteManagedFileCore(storagePath: string): Promise<CoreResult> {
  const abs = resolveManagerPath(storagePath)
  if (!abs) return { ok: false, status: 400, error: 'Invalid storage path' }
  if (!insideRoot(path.resolve(abs))) return { ok: false, status: 400, error: 'Invalid storage path' }

  const existed = await fileExists(abs)
  // abs already came from resolveManagerPath (validated + inside STORAGE_ROOT),
  // so unlink directly — lib/storage.deleteByStoragePath would re-apply its
  // stricter canonical-name guard and reject stray/legacy files.
  let unlinked = false
  if (existed) {
    try {
      await fs.promises.unlink(abs)
      unlinked = true
    } catch {
      unlinked = false
    }
  }
  // Tombstone any FileAsset row (never hard delete — desktop sync relies on tombstones).
  let dbUpdated = 0
  try {
    const res = await db.fileAsset.updateMany({ where: { storagePath, deletedAt: null }, data: { deletedAt: new Date() } })
    dbUpdated = res.count
  } catch { /* row may not exist */ }
  // Cascade (this round): an AppVersion record that PUBLISHES this exact file
  // must not outlive it — deactivate it so the platform falls back to
  // "available"/draft in Public Apps Settings. Identity is the full storage
  // key (name + embedded push timestamp), so ONLY the deleted occurrence is
  // deactivated — never its same-name siblings.
  let appVersionsDeactivated = 0
  const deletedBucket = storagePath.split('/')[0] || ''
  if (unlinked && deletedBucket === 'app-versions') {
    try {
      // PATH-CONVENTION NORMALIZATION: the storage manager addresses files
      // relative to STORAGE_ROOT ("app-versions/<key>") while
      // AppVersion.fileStorageKey is relative to the app-versions bucket
      // itself ("<key>" — e.g. "desktop/<file>" or flat legacy names).
      const avKey = storagePath.slice('app-versions/'.length)
      const res = await db.appVersion.updateMany({
        where: { fileStorageKey: avKey, isPublished: true },
        data: { isPublished: false, publishedAt: null },
      })
      appVersionsDeactivated = res.count
    } catch { /* no rows / table unavailable — tracker self-corrects via key match */ }
  }
  // Task 2-c-2 — cache-tag invalidation after the mutation.
  if ((unlinked || dbUpdated > 0) && deletedBucket === 'app-versions') {
    invalidateResponseCacheTag('app-versions')
  }
  return {
    ok: true,
    status: 200,
    payload: { success: true, existed, unlinked, dbTombstoned: dbUpdated, appVersionsDeactivated },
  }
}

/** Move ONE managed file — exact logic of the original POST /move. */
async function moveManagedFileCore(storagePath: string, targetFolder: string): Promise<CoreResult> {
  if (!storagePath) return { ok: false, status: 400, error: 'storagePath is required' }
  // Files always live inside a bucket — moving INTO the storage root is invalid.
  if (!targetFolder) return { ok: false, status: 400, error: 'targetFolder is required' }

  const sourceAbs = resolveManagerPath(storagePath)
  if (!sourceAbs) return { ok: false, status: 400, error: 'Invalid storage path' }
  if (!insideRoot(path.resolve(sourceAbs))) return { ok: false, status: 400, error: 'Invalid storage path' }

  const targetFolderAbs = resolveManagerFolderPath(targetFolder)
  if (!targetFolderAbs) return { ok: false, status: 400, error: 'Invalid target folder' }
  try {
    const st = await fs.promises.stat(targetFolderAbs)
    if (!st.isDirectory()) return { ok: false, status: 404, error: 'Target folder not found' }
  } catch {
    return { ok: false, status: 404, error: 'Target folder not found' }
  }

  let sourceStat: fs.Stats
  try {
    sourceStat = await fs.promises.stat(sourceAbs)
    if (!sourceStat.isFile()) throw new Error('not a file')
  } catch {
    return { ok: false, status: 404, error: 'File not found' }
  }

  const fileName = sourceAbs.split(path.sep).pop() || ''
  const targetAbs = path.join(targetFolderAbs, fileName)
  if (!insideRoot(path.resolve(targetAbs))) return { ok: false, status: 400, error: 'Invalid target path' }
  if (path.resolve(targetAbs) === path.resolve(sourceAbs)) {
    return { ok: false, status: 400, error: 'File is already in this folder' }
  }
  if (await fileExists(targetAbs)) {
    return { ok: false, status: 409, error: 'A file with this name already exists in the target folder' }
  }

  await fs.promises.rename(sourceAbs, targetAbs)

  const normalizedSource = storagePath.replace(/\\/g, '/')
  const sourceParts = normalizedSource.split('/').filter(Boolean)
  const sourceBucket = sourceParts[0] || ''
  const targetParts = targetFolder.replace(/\\/g, '/').split('/').filter(Boolean)
  const targetBucket = targetParts[0] || ''
  const newRel = [...targetParts, fileName].join('/')

  // Repoint FileAsset rows (file still exists — NOT a tombstone): the
  // relative path, the public URL and the bucket all follow the move.
  // Clear stale public URL (e.g., moving into non-public app-versions bucket).
  let fileAssetRows = 0
  try {
    const res = await db.fileAsset.updateMany({
      where: { storagePath: normalizedSource, deletedAt: null },
      data: {
        storagePath: newRel,
        url: publicFilePathForStoragePath(newRel) ?? '',
        bucket: targetBucket,
      },
    })
    fileAssetRows = res.count
  } catch { /* no rows for stray/legacy/system files */ }

  // AppVersion bookkeeping — three cases (within / out of / into the bucket);
  // an ACTIVE installer stays active on a within-bucket move.
  let appVersionsRepointed = 0
  let appVersionsDeactivated = 0
  if (sourceBucket === 'app-versions' || targetBucket === 'app-versions') {
    const avOld = sourceBucket === 'app-versions' ? normalizedSource.slice('app-versions/'.length) : null
    const avNew = targetBucket === 'app-versions' ? newRel.slice('app-versions/'.length) : null
    try {
      if (avOld && avNew) {
        const res = await db.appVersion.updateMany({
          where: { fileStorageKey: avOld },
          data: { fileStorageKey: avNew },
        })
        appVersionsRepointed = res.count
      } else if (avOld && !avNew) {
        const res = await db.appVersion.updateMany({
          where: { fileStorageKey: avOld },
          data: { fileStorageKey: avNew ?? undefined, isPublished: false, publishedAt: null },
        })
        appVersionsRepointed = res.count
        appVersionsDeactivated = res.count
      } else {
        const res = await db.appVersion.updateMany({
          where: { fileStorageKey: normalizedSource },
          data: { fileStorageKey: avNew as string },
        })
        appVersionsRepointed = res.count
      }
    } catch { /* no rows / table unavailable — tracker self-corrects */ }
    invalidateResponseCacheTag('app-versions')
  }

  return {
    ok: true,
    status: 200,
    payload: { success: true, storagePath: newRel, fileAssetRows, appVersionsRepointed, appVersionsDeactivated },
  }
}

/**
 * Recursively delete ONE folder (and its WHOLE subtree) — the multi-select
 * counterpart of deleteManagedFileCore. Disk rm -rf, then the same
 * bookkeeping as a file delete applied to every descendant:
 *   • FileAsset rows tombstoned by storage-path PREFIX (never hard delete).
 *   • Published AppVersion installers under the folder deactivated when the
 *     folder lives in the app-versions bucket (+ cache tag dropped).
 */
async function deleteFolderCore(folderPath: string): Promise<CoreResult> {
  if (!folderPath) return { ok: false, status: 400, error: 'Folder path is required' }
  const abs = resolveManagerFolderPath(folderPath)
  if (!abs) return { ok: false, status: 400, error: 'Invalid folder path' }
  if (!insideRoot(path.resolve(abs))) return { ok: false, status: 400, error: 'Invalid folder path' }
  // '' resolves to the STORAGE_ROOT itself — the bucket grid can never go away.
  if (path.resolve(abs) === path.resolve(STORAGE_ROOT)) {
    return { ok: false, status: 400, error: 'The storage root cannot be deleted' }
  }

  try {
    const st = await fs.promises.stat(abs)
    if (!st.isDirectory()) return { ok: false, status: 404, error: 'Folder not found' }
  } catch {
    return { ok: false, status: 404, error: 'Folder not found' }
  }

  // The whole subtree goes with the folder.
  try {
    await fs.promises.rm(abs, { recursive: true })
  } catch (e) {
    return { ok: false, status: 500, error: `Could not delete folder: ${(e as Error).message}` }
  }

  // Tombstone FileAsset rows of EVERY descendant (prefix match on the folder
  // path + '/'; folders themselves are never tracked as FileAssets).
  let dbTombstoned = 0
  try {
    const res = await db.fileAsset.updateMany({
      where: { storagePath: { startsWith: `${folderPath}/` }, deletedAt: null },
      data: { deletedAt: new Date() },
    })
    dbTombstoned = res.count
  } catch { /* no rows / table unavailable */ }

  let appVersionsDeactivated = 0
  const bucket = folderPath.split('/')[0] || ''
  if (bucket === 'app-versions') {
    try {
      const avPrefix = `${folderPath.slice('app-versions/'.length)}/`
      const res = await db.appVersion.updateMany({
        where: { fileStorageKey: { startsWith: avPrefix }, isPublished: true },
        data: { isPublished: false, publishedAt: null },
      })
      appVersionsDeactivated = res.count
    } catch { /* tracker self-corrects */ }
    invalidateResponseCacheTag('app-versions')
  }

  // A top-level bucket was deleted — drop the 30s dir cache so /overview updates immediately.
  if (!folderPath.includes('/')) dirCache = null

  return {
    ok: true,
    status: 200,
    payload: { success: true, removed: true, dbTombstoned, appVersionsDeactivated },
  }
}

/**
 * Move ONE folder (subtree travels with it) to another EXISTING folder —
 * the multi-select counterpart of moveManagedFileCore. A rename covers the
 * disk side; every descendant FileAsset/AppVersion row is repointed by path
 * prefix with the same three bucket cases as the single-file move.
 */
async function moveFolderCore(folderPath: string, targetFolder: string): Promise<CoreResult> {
  if (!folderPath) return { ok: false, status: 400, error: 'folderPath is required' }
  if (!targetFolder) return { ok: false, status: 400, error: 'targetFolder is required' }

  const sourceAbs = resolveManagerFolderPath(folderPath)
  if (!sourceAbs) return { ok: false, status: 400, error: 'Invalid folder path' }
  if (!insideRoot(path.resolve(sourceAbs))) return { ok: false, status: 400, error: 'Invalid folder path' }
  if (path.resolve(sourceAbs) === path.resolve(STORAGE_ROOT)) {
    return { ok: false, status: 400, error: 'The storage root cannot be moved' }
  }

  const targetFolderAbs = resolveManagerFolderPath(targetFolder)
  if (!targetFolderAbs) return { ok: false, status: 400, error: 'Invalid target folder' }
  try {
    const st = await fs.promises.stat(targetFolderAbs)
    if (!st.isDirectory()) return { ok: false, status: 404, error: 'Target folder not found' }
  } catch {
    return { ok: false, status: 404, error: 'Target folder not found' }
  }

  const folderName = folderPath.split('/').filter(Boolean).pop() || ''
  const targetAbs = path.join(targetFolderAbs, folderName)

  // Never move a folder into itself or one of its descendants.
  if (targetFolder === folderPath || targetFolder.startsWith(`${folderPath}/`)) {
    return { ok: false, status: 400, error: 'A folder cannot be moved into itself or its descendants' }
  }
  if (path.resolve(targetAbs) === path.resolve(sourceAbs)) {
    return { ok: false, status: 400, error: 'Folder is already in this folder' }
  }
  if (await fs.promises.stat(targetAbs).then(() => true, () => false)) {
    return { ok: false, status: 409, error: 'A folder with this name already exists in the target folder' }
  }

  await fs.promises.rename(sourceAbs, targetAbs)

  const sourceParts = folderPath.replace(/\\/g, '/').split('/').filter(Boolean)
  const targetParts = targetFolder.replace(/\\/g, '/').split('/').filter(Boolean)
  const sourceBucket = sourceParts[0] || ''
  const targetBucket = targetParts[0] || ''
  const newFolderPath = [...targetParts, folderName].join('/')

  // Repoint FileAsset rows of every descendant: prefix swap on the storage
  // path, recomputed public URL and the new bucket. originalName unchanged.
  let fileAssetRows = 0
  const oldPrefix = `${folderPath}/`
  const newPrefix = `${newFolderPath}/`
  try {
    const rows = await db.fileAsset.findMany({
      where: { storagePath: { startsWith: oldPrefix }, deletedAt: null },
      select: { id: true, storagePath: true },
    })
    for (const row of rows) {
      const childRel = `${newPrefix}${row.storagePath.slice(oldPrefix.length)}`
      try {
        await db.fileAsset.update({
          where: { id: row.id },
          data: {
            storagePath: childRel,
            url: publicFilePathForStoragePath(childRel) ?? '',
            bucket: targetBucket,
          },
        })
        fileAssetRows += 1
      } catch { /* skip this row — tracker self-corrects */ }
    }
  } catch { /* no rows */ }

  // AppVersion bookkeeping — same three cases as the single-file move.
  let appVersionsRepointed = 0
  let appVersionsDeactivated = 0
  if (sourceBucket === 'app-versions' || targetBucket === 'app-versions') {
    const avOldPrefix = sourceBucket === 'app-versions' ? `${folderPath.slice('app-versions/'.length)}/` : null
    const avNewPrefix = targetBucket === 'app-versions' ? `${newFolderPath.slice('app-versions/'.length)}/` : null
    try {
      if (avOldPrefix && avNewPrefix) {
        // WITHIN the bucket — repoint every descendant key; isPublished preserved.
        const rows = await db.appVersion.findMany({
          where: { fileStorageKey: { startsWith: avOldPrefix } },
          select: { id: true, fileStorageKey: true },
        })
        for (const row of rows) {
          if (!row.fileStorageKey) continue
          try {
            await db.appVersion.update({
              where: { id: row.id },
              data: { fileStorageKey: `${avNewPrefix}${row.fileStorageKey.slice(avOldPrefix.length)}` },
            })
            appVersionsRepointed += 1
          } catch { /* skip */ }
        }
      } else if (avOldPrefix && !avNewPrefix) {
        // OUT of the bucket — installers under the folder can no longer be
        // served; deactivate them (same shape as the single-file cascade).
        const res = await db.appVersion.updateMany({
          where: { fileStorageKey: { startsWith: avOldPrefix } },
          data: { isPublished: false, publishedAt: null },
        })
        appVersionsRepointed = res.count
        appVersionsDeactivated = res.count
      } else {
        // INTO the bucket — repoint rows that referenced the outside paths.
        const rows = await db.appVersion.findMany({
          where: { fileStorageKey: { startsWith: `${folderPath}/` } },
          select: { id: true, fileStorageKey: true },
        })
        for (const row of rows) {
          if (!row.fileStorageKey) continue
          try {
            await db.appVersion.update({
              where: { id: row.id },
              data: { fileStorageKey: `${avNewPrefix as string}${row.fileStorageKey.slice(folderPath.length + 1)}` },
            })
            appVersionsRepointed += 1
          } catch { /* skip */ }
        }
      }
    } catch { /* tracker self-corrects */ }
    invalidateResponseCacheTag('app-versions')
  }

  // A top-level folder may have been moved out of root — drop the 30s dir cache.
  if (!folderPath.includes('/')) dirCache = null

  return {
    ok: true,
    status: 200,
    payload: { success: true, folderPath: newFolderPath, fileAssetRows, appVersionsRepointed, appVersionsDeactivated },
  }
}

const DL_MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
  pdf: 'application/pdf',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
  txt: 'text/plain', json: 'application/json', csv: 'text/csv', xml: 'application/xml',
  html: 'text/html', md: 'text/markdown', log: 'text/plain',
  zip: 'application/zip', apk: 'application/vnd.android.package-archive',
  exe: 'application/vnd.microsoft.portable-executable',
  dmg: 'application/x-apple-diskimage', appimage: 'application/x-executable',
  deb: 'application/vnd.debian.binary-package', rpm: 'application/x-rpm',
}

function downloadMime(name: string): string {
  const ext = (name.split('.').pop() || '').toLowerCase()
  return DL_MIME_BY_EXT[ext] || 'application/octet-stream'
}

/** RFC 6266/5987 header pair — ASCII fallback + UTF-8 encoded form. */
function contentDispositionFor(name: string): string {
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_')
  const utf8 = encodeURIComponent(name)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`
}

app.get('/download', async (c) => {
  try {
    await requireAdmin(c)
    const storagePath = c.req.query('path') || ''
    const abs = resolveManagerPath(storagePath)
    if (!abs) return c.json({ success: false, error: 'Invalid storage path' }, 400)

    let fileStat: fs.Stats
    try {
      fileStat = await fs.promises.stat(abs)
      if (!fileStat.isFile()) throw new Error('not a file')
    } catch {
      return c.json({ success: false, error: 'File not found on disk' }, 404)
    }

    const fileName = abs.split(path.sep).pop() || 'file'
    const fileSize = fileStat.size
    const etag = `W/"${fileSize.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`
    const baseHeaders: Record<string, string> = {
      'Content-Type': downloadMime(fileName),
      'Content-Disposition': contentDispositionFor(fileName),
      'Accept-Ranges': 'bytes',
      ETag: etag,
      // Short client cache — the manager may re-download after changes.
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
    }

    // Conditional request on the full file → 304 (no body, no disk read).
    const ifNoneMatch = c.req.header('if-none-match')
    if (ifNoneMatch && !c.req.header('range')) {
      const matches = ifNoneMatch.split(',').map((t) => t.trim())
      if (matches.includes(etag) || matches.includes(etag.replace(/^W\//, '')) || ifNoneMatch.trim() === '*') {
        return new Response(null, {
          status: 304,
          headers: { ETag: etag, 'Cache-Control': baseHeaders['Cache-Control']!, 'Accept-Ranges': 'bytes' },
        })
      }
    }

    // Single-range support (resumable downloads / preview players).
    const rangeHeader = c.req.header('range')
    let start = 0
    let end = fileSize - 1
    let status = 200
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') {
          const suffix = Math.min(parseInt(m[2], 10), fileSize)
          start = Math.max(0, fileSize - suffix)
          end = fileSize - 1
        } else {
          start = parseInt(m[1], 10)
          end = m[2] === '' ? fileSize - 1 : Math.min(parseInt(m[2], 10), fileSize - 1)
        }
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${fileSize}` } })
        }
        status = 206
      }
    }

    const contentLength = end - start + 1
    const headers: Record<string, string> = { ...baseHeaders, 'Content-Length': String(contentLength) }
    if (status === 206) {
      headers['Content-Range'] = `bytes ${start}-${end}/${fileSize}`
    }

    const nodeStream = fs.createReadStream(abs, { start, end })
    nodeStream.on('error', (err) => {
      console.error('[admin-storage] download stream error:', err.message)
      nodeStream.destroy()
    })
    const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>
    return new Response(webStream, { status, headers })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── POST /download-batch { paths, name? } — MULTI-SELECT batch download ────
//
// 0.6.147 (user request: "download any or multi of them"): streams ONE zip
// archive of the selected files. Stored compression (level 0) on purpose —
// APK/AAB/EXE are already-compressed binaries; deflating them again would
// burn minutes of the 2-core ARM VPS CPU for ~0% size gain. Names inside the
// archive are deduped with a numeric suffix when two folders hold the same
// basename (mobile/release/apk/x.apk + mobile/debug/apk/x.apk).

const MAX_BATCH_FILES = 100
const MAX_BATCH_BYTES = 4 * 1024 * 1024 * 1024 // 4 GB — archiver handles zip64

app.post('/download-batch', async (c) => {
  try {
    await requireAdmin(c)
    const body = await c.req.json().catch(() => ({}))
    const rawPaths: unknown = body?.paths
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      return c.json({ success: false, error: 'paths (non-empty array) is required' }, 400)
    }
    if (rawPaths.length > MAX_BATCH_FILES) {
      return c.json({ success: false, error: `Too many files — select up to ${MAX_BATCH_FILES} per archive` }, 400)
    }

    // Resolve + validate EVERY path up front: one bad row fails the request
    // with that key in the message (the UI only offers real files, so this
    // is a guard against stale selections, not a normal path).
    const resolved: Array<{ abs: string; name: string; size: number }> = []
    const seen = new Set<string>()
    let totalBytes = 0
    for (const p of rawPaths) {
      if (typeof p !== 'string' || !p.trim()) continue
      const abs = resolveManagerPath(p)
      if (!abs) {
        return c.json({ success: false, error: `Invalid storage path: ${p}` }, 400)
      }
      if (seen.has(abs)) continue
      let st: fs.Stats
      try {
        st = await fs.promises.stat(abs)
        if (!st.isFile()) throw new Error('not a file')
      } catch {
        return c.json({ success: false, error: `File not found on disk: ${p}` }, 404)
      }
      seen.add(abs)
      totalBytes += st.size
      resolved.push({ abs, name: abs.split(path.sep).pop() || 'file', size: st.size })
    }
    if (resolved.length === 0) {
      return c.json({ success: false, error: 'No valid files selected' }, 400)
    }
    if (totalBytes > MAX_BATCH_BYTES) {
      return c.json({ success: false, error: `Selection too large (${(totalBytes / (1024 * 1024 * 1024)).toFixed(1)} GB) — download in smaller batches` }, 413)
    }

    // Dedupe archive-internal names (numeric suffix before the extension).
    const used = new Map<string, number>()
    const zipNames = resolved.map((f) => {
      const n = used.get(f.name.toLowerCase()) ?? 0
      used.set(f.name.toLowerCase(), n + 1)
      if (n === 0) return f.name
      const dot = f.name.lastIndexOf('.')
      return dot > 0 ? `${f.name.slice(0, dot)}-${n + 1}${f.name.slice(dot)}` : `${f.name}-${n + 1}`
    })

    // archiver v8 — ZipArchive class (pure ESM); level 0 = STORE so the
    // already-compressed binaries are never deflated again on the 2-core CPU.
    const archive = new ZipArchive({ zlib: { level: 0 } })
    archive.on('warning', (err) => console.warn('[admin-storage] download-batch warning:', (err as Error).message))
    archive.on('error', (err) => console.error('[admin-storage] download-batch error:', (err as Error).message))
    for (const [i, f] of resolved.entries()) {
      archive.file(f.abs, { name: zipNames[i] })
    }
    void archive.finalize()

    const rawName = typeof body?.name === 'string' ? body.name.trim() : ''
    const zipName = (rawName || `blasti-artifacts-${new Date().toISOString().slice(0, 10)}`).slice(0, 120)
    const finalName = zipName.toLowerCase().endsWith('.zip') ? zipName : `${zipName}.zip`

    const nodeStream = archive as unknown as Readable
    const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>
    return new Response(webStream, {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': contentDispositionFor(finalName),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /flat?bucket=... — recursive flat listing of one bucket ────────────
//
// Navigation upgrade for the manager UI: alongside the 3-level drill-down
// (bucket → year → month) there is now a FLAT view — every file of the bucket
// in ONE scrollable, sortable, searchable table (a folder column shows where
// each file lives). Reuses walkStorage()'s single recursive pass + the
// FileAsset tracked map. Sorted by mtime desc server-side; the client
// re-sorts/searches freely.

app.get('/flat', async (c) => {
  try {
    await requireAdmin(c)
    const bucket = c.req.query('bucket') || ''
    // Generic folder model: legacy buckets, system dirs AND arbitrary
    // admin-created buckets all flatten the same way.
    if (!isValidBucketSegment(bucket)) {
      return c.json({ success: false, error: 'Invalid bucket' }, 400)
    }
    const bucketDir = path.join(STORAGE_ROOT, bucket)
    if (!insideRoot(bucketDir)) return c.json({ success: false, error: 'Invalid bucket' }, 400)
    try {
      const st = await fs.promises.stat(bucketDir)
      if (!st.isDirectory()) return c.json({ success: false, error: 'Bucket not found' }, 404)
    } catch {
      return c.json({ success: false, error: 'Bucket not found' }, 404)
    }

    const [walk, tracked] = await Promise.all([walkStorage(), loadTrackedMap()])
    const files = walk.files
      .filter((f) => f.bucket === bucket)
      .map((f) => ({
        name: f.name,
        storagePath: f.rel,
        folder: f.mm && f.yyyy ? `${f.yyyy}/${f.mm}` : f.yyyy ? f.yyyy : '',
        size: f.size,
        mtimeMs: f.mtimeMs,
        url: publicFilePathForStoragePath(f.rel),
        tracked: tracked.has(f.rel),
      }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)

    return c.json({ bucket, files, walkErrors: walk.errors })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── DELETE /file { storagePath } ───────────────────────────────────────────

app.delete('/file', async (c) => {
  try {
    await requireAdmin(c)
    let body: { storagePath?: string } = {}
    try {
      body = await c.req.json()
    } catch { /* empty body */ }
    // Thin HTTP wrapper around deleteManagedFileCore (shared with the batch
    // endpoints — see MUTATION CORES above).
    const result = await deleteManagedFileCore((body.storagePath || '').trim())
    if (!result.ok) return c.json({ success: false, error: result.error }, result.status as 400)
    return c.json(result.payload)
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── POST /rename { storagePath, newName } ──────────────────────────────────
//
// Renames ONE managed file IN PLACE (same directory — bare filename only, no
// cross-directory moves, so bucket semantics stay intact). Downstream
// bookkeeping follows the rename:
//   • FileAsset rows referencing the old storage path are repointed (never
//     tombstoned — the file still exists, desktop sync must converge).
//   • AppVersion rows in the app-versions bucket are repointed too — renaming
//     the CURRENTLY ACTIVE installer keeps it active under its new name
//     (identity travels with the file), and the 'app-versions' cache tag is
//     dropped so the live tracker + public active listing re-read at once.
app.post('/rename', async (c) => {
  try {
    await requireAdmin(c)
    let body: { storagePath?: string; newName?: string } = {}
    try {
      body = await c.req.json()
    } catch { /* empty body */ }
    const storagePath = (body.storagePath || '').trim()
    const newName = (body.newName || '').trim()
    if (!storagePath) return c.json({ success: false, error: 'storagePath is required' }, 400)
    // Bare filename matching MANAGER_FILENAME_RE — prevents renaming a file
    // to a name that resolveManagerPath() would subsequently reject forever.
    if (!newName || /[\\/]/.test(newName) || newName === '.' || newName === '..' || newName.includes('..')) {
      return c.json({ success: false, error: 'Invalid new name' }, 400)
    }
    if (!MANAGER_FILENAME_RE.test(newName) || isSensitiveSegment(newName)) {
      return c.json({ success: false, error: 'Invalid or restricted new name (use letters, digits, ., _, -, spaces; max 120 chars)' }, 400)
    }

    const abs = resolveManagerPath(storagePath)
    if (!abs) return c.json({ success: false, error: 'Invalid storage path' }, 400)
    if (!insideRoot(path.resolve(abs))) return c.json({ success: false, error: 'Invalid storage path' }, 400)

    const existed = await fileExists(abs)
    if (!existed) return c.json({ success: false, error: 'File not found' }, 404)

    const targetAbs = path.join(path.dirname(abs), newName)
    if (!insideRoot(path.resolve(targetAbs))) return c.json({ success: false, error: 'Invalid target path' }, 400)
    if (path.resolve(targetAbs) === path.resolve(abs)) {
      return c.json({ success: false, error: 'Name unchanged' }, 400)
    }
    if (await fileExists(targetAbs)) {
      return c.json({ success: false, error: 'A file with this name already exists in this folder' }, 409)
    }

    await fs.promises.rename(abs, targetAbs)

    // Same-directory rename → the relative path changes only in its tail.
    const normalized = storagePath.replace(/\\/g, '/')
    const slashIdx = normalized.lastIndexOf('/')
    const newStoragePath = slashIdx === -1 ? newName : `${normalized.slice(0, slashIdx + 1)}${newName}`

    // Repoint FileAsset rows (file still exists — NOT a tombstone) including URL.
    let fileAssetRows = 0
    try {
      const res = await db.fileAsset.updateMany({
        where: { storagePath: normalized, deletedAt: null },
        data: {
          storagePath: newStoragePath,
          originalName: newName,
          url: publicFilePathForStoragePath(newStoragePath) ?? '',
        },
      })
      fileAssetRows = res.count
    } catch { /* no rows for stray/legacy files */ }

    // Repoint AppVersion rows (renaming the ACTIVE installer keeps it
    // published under the new name — identity = exact storage key).
    // Same path-convention normalization as the delete cascade above:
    // AppVersion.fileStorageKey is relative to the app-versions bucket.
    let appVersionsRepointed = 0
    const bucket = storagePath.split('/')[0] || ''
    if (bucket === 'app-versions') {
      const avKey = storagePath.slice('app-versions/'.length)
      const avKeyNew = newStoragePath.slice('app-versions/'.length)
      try {
        const res = await db.appVersion.updateMany({
          where: { fileStorageKey: avKey },
          data: { fileStorageKey: avKeyNew, fileName: newName },
        })
        appVersionsRepointed = res.count
      } catch { /* no linked rows */ }
      // The live tracker + public active listing derive from this bucket —
      // refresh their cache entries.
      invalidateResponseCacheTag('app-versions')
    }

    return c.json({ success: true, storagePath: newStoragePath, fileAssetRows, appVersionsRepointed })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── POST /move { storagePath, targetFolder } — move a file ─────────────────
//
// Moves ONE managed file to another EXISTING folder (cross-bucket allowed;
// the filename travels unchanged; NEVER overwrites — 409 on conflict).
// Downstream bookkeeping follows the move:
//   • FileAsset rows referencing the old storage path are repointed (never
//     tombstoned — the file still exists) including their bucket + URL.
//   • AppVersion rows in the app-versions bucket are repointed the same way
//     as POST /rename (same path-convention normalization: AppVersion
//     .fileStorageKey is relative to the app-versions BUCKET):
//       - WITHIN app-versions: repoint; an ACTIVE installer stays active
//         (identity travels with the file).
//       - OUT of app-versions: the installer is no longer servable from the
//         public route — deactivate it (isPublished:false, publishedAt:null),
//         same cascade shape as DELETE /file.
//       - INTO app-versions: repoint rows referencing the old (outside)
//         path; isPublished is NOT preserved (the source was outside).
//   • The 'app-versions' response-cache tag is dropped when either side of
//     the move touches that bucket.
app.post('/move', async (c) => {
  try {
    await requireAdmin(c)
    let body: { storagePath?: string; targetFolder?: string } = {}
    try {
      body = await c.req.json()
    } catch { /* empty body */ }
    // Thin HTTP wrapper around moveManagedFileCore (shared with the batch
    // endpoints — see MUTATION CORES above).
    const result = await moveManagedFileCore(
      (body.storagePath || '').trim(),
      (body.targetFolder || '').trim(),
    )
    if (!result.ok) return c.json({ success: false, error: result.error }, result.status as 400)
    return c.json(result.payload)
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── MULTI-SELECT BATCH ENDPOINTS (Storage Manager multi-select) ────────────
//
// Both accept a MIXED list of storage paths (files AND folders) and process
// every item independently:
//   • Classification is disk-truth (stat), not name-shape — a path that
//     exists as a folder is handled by the folder core, one that exists as
//     a file by the file core; anything else reports a per-item 404.
//   • Paths INSIDE another selected folder are dropped up-front ("subsumed")
//     — the parent's recursive delete/move already covers them, and the
//     response counts them as processed.
//   • One failing item NEVER fails the request — the response carries
//     per-item results so the UI can show "N of M processed".

const MAX_BATCH_PATHS = 500

/** Per-item batch result entry (mirrors the core payloads, plus errors). */
interface BatchItemResult {
  storagePath: string
  ok: boolean
  error?: string
  [key: string]: unknown
}

/** Validate + dedupe the batch `paths` array. */
function parseBatchPaths(raw: unknown): { paths: string[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: 'paths must be an array of storage paths' }
  const seen = new Set<string>()
  for (const p of raw) {
    if (typeof p !== 'string') continue
    const v = p.trim().replace(/\\/g, '/')
    if (v) seen.add(v)
  }
  const paths = [...seen]
  if (paths.length === 0) return { error: 'paths must contain at least one storage path' }
  if (paths.length > MAX_BATCH_PATHS) return { error: `Too many paths — ${MAX_BATCH_PATHS} per request maximum` }
  return { paths }
}

/**
 * Drop every path that sits INSIDE another selected folder — the parent's
 * recursive delete/move already carries those files/subfolders. Shallowest
 * first; returns the kept paths + how many were subsumed.
 */
function subsumeSelectedPaths(paths: string[]): { kept: string[]; subsumed: number } {
  const sorted = [...paths].sort((a, b) => a.split('/').length - b.split('/').length)
  const kept: string[] = []
  let subsumed = 0
  for (const p of sorted) {
    const covered = kept.some((k) => p.startsWith(`${k}/`))
    if (covered) {
      subsumed += 1
      continue
    }
    kept.push(p)
  }
  return { kept, subsumed }
}

/** Disk-truth classification — stat based, so it also works offline. */
async function classifyBatchEntry(p: string): Promise<'file' | 'folder' | 'missing'> {
  const folderAbs = resolveManagerFolderPath(p)
  if (folderAbs) {
    try {
      if ((await fs.promises.stat(folderAbs)).isDirectory()) return 'folder'
    } catch { /* fall through */ }
  }
  const fileAbs = resolveManagerPath(p)
  if (fileAbs) {
    try {
      if ((await fs.promises.stat(fileAbs)).isFile()) return 'file'
    } catch { /* fall through */ }
  }
  return 'missing'
}

// POST /delete-batch { paths: string[] } — mixed files + folders, recursive.
app.post('/delete-batch', async (c) => {
  try {
    await requireAdmin(c)
    let body: { paths?: unknown } = {}
    try {
      body = await c.req.json()
    } catch { /* empty body */ }
    const parsed = parseBatchPaths(body.paths)
    if ('error' in parsed) return c.json({ success: false, error: parsed.error }, 400)

    const { kept, subsumed } = subsumeSelectedPaths(parsed.paths)
    const results: BatchItemResult[] = []
    for (const p of kept) {
      const kind = await classifyBatchEntry(p)
      if (kind === 'missing') {
        results.push({ storagePath: p, ok: false, error: 'Not found on disk' })
        continue
      }
      const r = kind === 'folder' ? await deleteFolderCore(p) : await deleteManagedFileCore(p)
      results.push(r.ok ? { storagePath: p, ok: true, ...r.payload } : { storagePath: p, ok: false, error: r.error })
    }

    const processed = results.filter((r) => r.ok).length + subsumed
    const failed = results.length - results.filter((r) => r.ok).length
    return c.json({ success: true, total: parsed.paths.length, processed, failed, subsumed, results })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// POST /move-batch { paths: string[], targetFolder: string } — mixed files +
// folders; folder subtrees travel together and their rows follow.
app.post('/move-batch', async (c) => {
  try {
    await requireAdmin(c)
    let body: { paths?: unknown; targetFolder?: string } = {}
    try {
      body = await c.req.json()
    } catch { /* empty body */ }
    const parsed = parseBatchPaths(body.paths)
    if ('error' in parsed) return c.json({ success: false, error: parsed.error }, 400)
    const targetFolder = (body.targetFolder || '').trim()
    if (!targetFolder) return c.json({ success: false, error: 'targetFolder is required' }, 400)
    if (!resolveManagerFolderPath(targetFolder)) {
      return c.json({ success: false, error: 'Invalid target folder' }, 400)
    }

    const { kept, subsumed } = subsumeSelectedPaths(parsed.paths)
    const results: BatchItemResult[] = []
    for (const p of kept) {
      const kind = await classifyBatchEntry(p)
      if (kind === 'missing') {
        results.push({ storagePath: p, ok: false, error: 'Not found on disk' })
        continue
      }
      const r = kind === 'folder'
        ? await moveFolderCore(p, targetFolder)
        : await moveManagedFileCore(p, targetFolder)
      results.push(r.ok ? { storagePath: p, ok: true, ...r.payload } : { storagePath: p, ok: false, error: r.error })
    }

    const processed = results.filter((r) => r.ok).length + subsumed
    const failed = results.length - results.filter((r) => r.ok).length
    return c.json({ success: true, total: parsed.paths.length, processed, failed, subsumed, results })
  } catch (e) {
    const err = authErrorResponse(e)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

export { app as adminStorageRoutes }
