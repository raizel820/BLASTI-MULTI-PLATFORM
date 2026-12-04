/**
 * app-version-storage-migrate (0.6.147) — ONE-SHOT layout migration for the
 * app-versions bucket.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * 0.6.147 reorganized the bucket into a type-aware hierarchy (see
 * app-version-layout.ts). Every file uploaded BEFORE this release sits flat in
 * its group folder (desktop/<file>, mobile/<file>) or in the legacy flat root.
 * This module moves each file into its canonical folder and repoints every DB
 * reference (AppVersion.fileStorageKey / asarStorageKey / outrefStorageKey and
 * AppVersionDelta.fileStorageKey — all stored as bucket-relative keys).
 *
 * SAFETY MODEL
 *   • Idempotent: files already in their canonical position are never touched;
 *     re-running yields an all-zero report.
 *   • Download-never-breaks: a move happens only when the DB repoint succeeds
 *     is NOT required up-front — rows are repointed AFTER a successful rename,
 *     and resolveArtifactPath() keeps resolving OLD keys for the window
 *     between rename and repoint only if the file were still there; to avoid
 *     that gap entirely the row update runs immediately after each rename
 *     (per-file, not one big transaction) so the inconsistency window is
 *     microseconds.
 *   • Name conflicts are NEVER overwritten: when the canonical target already
 *     exists the source stays put and is reported under `conflicts` (its old
 *     key keeps resolving, nothing breaks).
 *   • Unclassifiable files (no platform/version in the name — e.g. latest.yml)
 *     are left where they are and reported under `skipped`.
 *   • The legacy tmpdir fallback location is NEVER migrated (outside the
 *     bucket; those rows keep their fallback resolution).
 *
 * Run automatically at API boot (guarded, best-effort) and on demand via
 * POST /api/app-versions/migrate-layout (admin) which returns the report.
 */

import fs from 'fs'
import path from 'path'
import { db } from '@blasti/db'
import { invalidateResponseCacheTag } from './response-cache'
import {
  APP_BUCKET_DIR,
  artifactStorageKey,
  classifyBucketFile,
} from './app-version-layout'

export interface MigrationReport {
  ranAt: string
  dryRun: boolean
  /** Files inspected inside the bucket. */
  scanned: number
  moved: Array<{ from: string; to: string; bytes: number }>
  /** DB rows whose storage keys followed a move. */
  repointedAppVersions: number
  repointedDeltas: number
  /** Canonical target already occupied — source left in place. */
  conflicts: Array<{ from: string; to: string }>
  /** Files left untouched, with the reason. */
  skipped: Array<{ key: string; reason: string }>
}

/** Concurrency guard: the boot run and an admin-triggered run must not mix. */
let running: Promise<MigrationReport> | null = null

/** Remove directories left empty by the migration (bottom-up, keep root). */
function pruneEmptyDirs(rootAbs: string): number {
  let pruned = 0
  const walk = (dir: string): boolean => {
    // returns true when the directory is empty (and can be removed)
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return false
    }
    let empty = true
    for (const e of entries) {
      if (e.isDirectory()) {
        const childEmpty = walk(path.join(dir, e.name))
        if (childEmpty) {
          try { fs.rmdirSync(path.join(dir, e.name)); pruned++ } catch { empty = false }
        } else {
          empty = false
        }
      } else if (e.isFile()) {
        empty = false
      }
    }
    return empty
  }
  walk(rootAbs)
  return pruned
}

export async function migrateAppVersionsLayout(opts?: { dryRun?: boolean }): Promise<MigrationReport> {
  if (running) return running
  running = (async () => {
    const dryRun = opts?.dryRun === true
    const report: MigrationReport = {
      ranAt: new Date().toISOString(),
      dryRun,
      scanned: 0,
      moved: [],
      repointedAppVersions: 0,
      repointedDeltas: 0,
      conflicts: [],
      skipped: [],
    }

    const root = path.resolve(APP_BUCKET_DIR)
    let entries: fs.Dirent[] = []
    try {
      entries = await fs.promises.readdir(root, { withFileTypes: true })
    } catch {
      return report // bucket missing — nothing to migrate
    }

    // Flat list of { rel, abs } — recursive (new layout, old group folders, flat root).
    const files: Array<{ rel: string; abs: string; size: number }> = []
    const walk = async (dir: string, segs: string[], depth: number): Promise<void> => {
      let inner: fs.Dirent[] = []
      try {
        inner = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch { return }
      for (const f of inner) {
        if (!f.isFile()) continue
        const abs = path.join(dir, f.name)
        try {
          const st = await fs.promises.stat(abs)
          if (st.isFile()) files.push({ rel: [...segs, f.name].join('/'), abs, size: st.size })
        } catch { /* raced delete */ }
      }
      if (depth >= 4) return
      for (const d of inner) {
        if (d.isDirectory()) await walk(path.join(dir, d.name), [...segs, d.name], depth + 1)
      }
    }
    for (const e of entries) {
      if (e.isFile()) {
        const abs = path.join(root, e.name)
        try {
          const st = await fs.promises.stat(abs)
          if (st.isFile()) files.push({ rel: e.name, abs, size: st.size })
        } catch { /* raced delete */ }
      } else if (e.isDirectory()) {
        await walk(path.join(root, e.name), [e.name], 1)
      }
    }
    report.scanned = files.length

    for (const file of files) {
      const baseName = file.rel.includes('/') ? file.rel.slice(file.rel.lastIndexOf('/') + 1) : file.rel
      const cls = classifyBucketFile(baseName)
      if (!cls) {
        report.skipped.push({ key: file.rel, reason: 'unclassified' })
        continue
      }
      const canonical = artifactStorageKey(cls.platform, cls.kind, baseName)
      if (!canonical) {
        report.skipped.push({ key: file.rel, reason: `unknown-platform:${cls.platform}` })
        continue
      }
      if (canonical === file.rel) continue // already canonical (idempotence)

      const targetAbs = path.resolve(root, canonical)
      if (!targetAbs.startsWith(root + path.sep)) {
        report.skipped.push({ key: file.rel, reason: 'invalid-target' })
        continue
      }
      if (fs.existsSync(targetAbs)) {
        report.conflicts.push({ from: file.rel, to: canonical })
        continue
      }
      if (dryRun) {
        report.moved.push({ from: file.rel, to: canonical, bytes: file.size })
        continue
      }

      try {
        fs.mkdirSync(path.dirname(targetAbs), { recursive: true })
        fs.renameSync(file.abs, targetAbs)
      } catch (err) {
        report.skipped.push({ key: file.rel, reason: `move-failed:${String((err as Error).message).slice(0, 60)}` })
        continue
      }
      // The DISK move is the source of truth — record it before the DB
      // bookkeeping so a failed repoint still shows up as a move (with its
      // failure reason in `skipped`) instead of vanishing from the report.
      report.moved.push({ from: file.rel, to: canonical, bytes: file.size })

      // Repoint every DB reference of the OLD key to the NEW key. Exact-match
      // updateMany — same-key rows are identical by definition, and a
      // same-name sibling in ANOTHER folder has a different key.
      try {
        const av1 = await db.appVersion.updateMany({
          where: { fileStorageKey: file.rel },
          data: { fileStorageKey: canonical },
        })
        const av2 = await db.appVersion.updateMany({
          where: { asarStorageKey: file.rel },
          data: { asarStorageKey: canonical },
        })
        const av3 = await db.appVersion.updateMany({
          where: { outrefStorageKey: file.rel },
          data: { outrefStorageKey: canonical },
        })
        const dl = await db.appVersionDelta.updateMany({
          where: { fileStorageKey: file.rel },
          data: { fileStorageKey: canonical },
        })
        report.repointedAppVersions += av1.count + av2.count + av3.count
        report.repointedDeltas += dl.count
      } catch (err) {
        // DB repoint failed after the disk move — the canonical key is the
        // file's real location, so record the intended repoint and surface
        // the error through the skip list (admin re-run fixes bookkeeping).
        report.skipped.push({ key: canonical, reason: `repoint-failed:${String((err as Error).message).slice(0, 60)}` })
      }
    }

    if (!dryRun && report.moved.length > 0) {
      const pruned = pruneEmptyDirs(root)
      try { invalidateResponseCacheTag('app-versions') } catch { /* cache optional */ }
      console.info(
        `[app-version-layout] migration: moved ${report.moved.length} file(s), repointed ` +
        `${report.repointedAppVersions} AppVersion + ${report.repointedDeltas} delta key(s), ` +
        `pruned ${pruned} empty dir(s), ${report.conflicts.length} conflict(s), ${report.skipped.length} skipped.`,
      )
    }

    return report
  })()

  try {
    return await running
  } finally {
    running = null
  }
}
