/**
 * Files / media source (spec 4): content-addressed (SHA-256) storage.
 *
 *  - Identical content is stored ONCE across all snapshots (dedup).
 *  - Renames/moves are NOT new content: the same hash gets a new logicalPath
 *    reference - zero re-upload, full version history preserved.
 *  - Every snapshot registers blob_refs with logicalPath so any snapshot can
 *    rebuild the exact tree; previous versions stay referenced (spec 4.7).
 *  - Shared-blob deletion safety comes from refcounting in the meta store:
 *    a blob is only deletable when NO retained snapshot references it
 *    (spec 4.9, fixes the audited cross-backup file-deletion bug).
 *  - Large files are hashed/encrypted/uploaded as streams - never fully in
 *    RAM (spec 4.11, 14.2).
 */
import path from 'node:path'
import { walkDir } from '../core/util'
import { safeJoin } from '../core/security'
import type { CollectContext, ManifestComponent, RestoreContext, SourceCollector } from '../core/types'

export interface FilesSourceOptions {
  roots: string[]
  excludes?: string[]
  followFileSymlinks?: boolean
}

const DEFAULT_EXCLUDES = [
  '**/node_modules/**',
  '**/.git/**',
  '**/tmp/**',
  '**/*.tmp',
  '**/.DS_Store',
]

export class FilesSource implements SourceCollector {
  readonly kind = 'files' as const
  readonly name = 'media'
  private opts: FilesSourceOptions

  constructor(opts: FilesSourceOptions) {
    this.opts = opts
  }

  async collect(ctx: CollectContext): Promise<ManifestComponent> {
    const blobs: ManifestComponent['blobs'] = []
    const meta: Record<string, unknown> = { roots: this.opts.roots }
    let fileCount = 0
    let totalBytes = 0
    let newBlobs = 0
    let reusedBlobs = 0

    for (const root of this.opts.roots) {
      const excludes = [...DEFAULT_EXCLUDES, ...(this.opts.excludes ?? [])]
      const matchesExcludes = (rel: string) =>
        excludes.some((pattern) =>
          pattern.includes('**')
            ? new RegExp('^' + pattern.replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\//g, '\\/') + '$').test(rel)
            : rel.includes(pattern),
        )
      const entries = walkDir(root, {
        excludes: (rel, isDir) => matchesExcludes(rel) || (isDir && rel.startsWith('.vault-')),
        followFileSymlinks: this.opts.followFileSymlinks ?? false,
      })
      // single root keeps clean paths (uploads/...) - multi-root prefixes to
      // avoid collisions between identically-named subtrees
      const prefix = this.opts.roots.length === 1 ? '' : `${path.basename(root)}/`
      for (const entry of entries) {
        const logicalPath = `${prefix}${entry.rel}`
        try {
          const ref = await ctx.seal(entry.abs, {
            componentId: this.name,
            contentKind: 'media',
            logicalPath,
            mtimeMs: entry.mtimeMs,
          })
          blobs.push(ref)
          fileCount++
          totalBytes += ref.bytes
          if (ref.deduped) reusedBlobs++
          else newBlobs++
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err)
          ctx.log('warn', `media file skipped: ${logicalPath}`, { error })
          if (!meta.skipped) meta.skipped = []
          ;(meta.skipped as Array<Record<string, string>>).push({ path: logicalPath, error })
        }
      }
    }
    meta.files = fileCount
    meta.totalBytes = totalBytes
    meta.newBlobs = newBlobs
    meta.reusedBlobs = reusedBlobs
    return {
      id: this.name,
      type: 'files',
      source: this.name,
      status: Object.keys(meta.skipped ?? {}).length > 0 && fileCount === 0 ? 'partial' : 'complete',
      critical: true,
      blobs,
      meta,
    }
  }

  /** rebuild the media tree from blob refs (optionally filtered to a path or
   *  file group - spec 4.13 selective restore) */
  async restore(
    ctx: RestoreContext,
    component: ManifestComponent,
    filter?: (logicalPath: string) => boolean,
  ): Promise<{ restored: number; detail?: Record<string, unknown> }> {
    let restored = 0
    const skipped: string[] = []
    for (const blob of component.blobs) {
      if (!blob.logicalPath) continue
      if (filter && !filter(blob.logicalPath)) continue
      if (ctx.dryRun) {
        restored++
        continue
      }
      try {
        // traversal guard: a tampered manifest can never escape the target
        const dest = safeJoin(ctx.targetRoot, blob.logicalPath)
        await ctx.materialize(blob.hash, dest)
        restored++
      } catch (err) {
        skipped.push(`${blob.logicalPath}: ${err instanceof Error ? err.message : String(err)}`)
        ctx.log('warn', `media restore failed for ${blob.logicalPath}`, {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return { restored, detail: { skipped } }
  }
}
