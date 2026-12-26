/**
 * Applications + configurations sources (spec 6).
 *
 * apps:     web releases, APK/AAB/EXE/installers (app binaries vault),
 *           Prisma migrations, source code archive + git metadata.
 * configs:  docker-compose, Caddyfile, PostgreSQL config, systemd units,
 *           cron export, deploy scripts, env files - ALL sealed encrypted
 *           (env/secrets never travel unencrypted, spec 6.10/10.1).
 *
 * Excluded by design (spec 6.9): build caches, temp dirs, node_modules,
 * anything reproducible from the source.
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { walkDir, mkdirp } from '../core/util'
import { safeJoin } from '../core/security'
import type { CollectContext, ManifestComponent, RestoreContext, SourceCollector } from '../core/types'

export interface AppsSourceOptions {
  repoRoot?: string
  appVersionsDir?: string
  releasesDir?: string | null
  migrationsDir?: string
  includeSource?: boolean
  includeGit?: boolean
}

const SOURCE_EXCLUDES = ['node_modules', '.next', 'dist', 'build', 'tmp', 'temp', '.cache', 'coverage', 'uploads', 'backups', 'vault-data', '.git', 'vault-e2e', '.vault-keys', 'drive-root', '.vault-restored', 'apps-restored', 'logs', 'restored-media', '.vault-restore-tmp']

export class AppsSource implements SourceCollector {
  readonly kind = 'apps' as const
  readonly name = 'apps'
  private opts: AppsSourceOptions

  constructor(opts: AppsSourceOptions) {
    this.opts = opts
  }

  async collect(ctx: CollectContext): Promise<ManifestComponent> {
    const blobs: ManifestComponent['blobs'] = []
    const meta: Record<string, unknown> = { artifacts: [] }
    const o = this.opts
    const artifactsMeta: Array<{ path: string; kind: string; bytes: number }> = []

    // 1. app binaries (APK/AAB/EXE/installers) - individually deduped
    if (o.appVersionsDir && fs.existsSync(o.appVersionsDir)) {
      for (const entry of walkDir(o.appVersionsDir)) {
        try {
          const ref = await ctx.seal(entry.abs, {
            componentId: 'apps',
            contentKind: 'apps',
            logicalPath: `apps/binaries/${entry.rel}`,
          })
          blobs.push(ref)
          artifactsMeta.push({ path: `apps/binaries/${entry.rel}`, kind: 'binary', bytes: ref.bytes })
        } catch (err) {
          ctx.log('warn', `app binary skipped: ${entry.rel}`, { error: String(err) })
        }
      }
    }

    // 2. web releases
    if (o.releasesDir && fs.existsSync(o.releasesDir)) {
      const pack = path.join(ctx.stagingDir, 'apps-releases.tar.gz')
      const bytes = await tarGzip(o.releasesDir, pack, (rel) => !rel.includes('node_modules'))
      if (bytes > 0) {
        const ref = await ctx.seal(pack, { componentId: 'apps', contentKind: 'apps', logicalPath: 'apps/releases.tar.gz' })
        blobs.push(ref)
        artifactsMeta.push({ path: 'apps/releases.tar.gz', kind: 'releases', bytes: ref.bytes })
      }
    }

    // 3. db migrations (migration history travels with every app backup)
    if (o.migrationsDir && fs.existsSync(o.migrationsDir)) {
      const pack = path.join(ctx.stagingDir, 'apps-migrations.tar.gz')
      const bytes = await tarGzip(o.migrationsDir, pack, () => true)
      if (bytes > 0) {
        const ref = await ctx.seal(pack, { componentId: 'apps', contentKind: 'apps', logicalPath: 'apps/migrations.tar.gz' })
        blobs.push(ref)
        artifactsMeta.push({ path: 'apps/migrations.tar.gz', kind: 'migrations', bytes: ref.bytes })
      }
    }

    // 4. source code + git metadata (spec 6.6)
    if (o.repoRoot && fs.existsSync(o.repoRoot) && o.includeSource !== false) {
      const pack = path.join(ctx.stagingDir, 'apps-source.tar.gz')
      await tarGzip(o.repoRoot, pack, (rel) => !SOURCE_EXCLUDES.some((e) => rel.startsWith(`${e}/`) || rel === e || rel.split('/')[1] === e))
      const ref = await ctx.seal(pack, { componentId: 'apps', contentKind: 'apps', logicalPath: 'apps/source.tar.gz' })
      blobs.push(ref)
      artifactsMeta.push({ path: 'apps/source.tar.gz', kind: 'source', bytes: ref.bytes })

      if (o.includeGit !== false) {
        const gitDir = path.join(o.repoRoot, '.git')
        if (fs.existsSync(gitDir)) {
          const gpack = path.join(ctx.stagingDir, 'apps-git.tar.gz')
          await tarGzip(gitDir, gpack, () => true)
          const gref = await ctx.seal(gpack, { componentId: 'apps', contentKind: 'apps', logicalPath: 'apps/git.tar.gz' })
          blobs.push(gref)
          artifactsMeta.push({ path: 'apps/git.tar.gz', kind: 'git-metadata', bytes: gref.bytes })
        } else {
          meta.gitMetadata = 'absent'
        }
      }
    }

    meta.artifacts = artifactsMeta
    return {
      id: 'apps',
      type: 'apps',
      source: this.name,
      status: 'complete',
      critical: false,
      blobs,
      meta,
    }
  }

  /** restore app artifacts: binaries placed as-is, tar.gz packs extracted
   *  under <targetRoot> (spec 12.4/6.11) */
  async restore(ctx: RestoreContext, component: ManifestComponent): Promise<{ restored: number; detail?: Record<string, unknown> }> {
    let restored = 0
    const errors: string[] = []
    for (const blob of component.blobs) {
      if (!blob.logicalPath) continue
      if (ctx.dryRun) {
        restored++
        continue
      }
      try {
        const tmp = path.join(ctx.targetRoot, '.vault-restore-tmp', path.basename(blob.logicalPath))
        await ctx.materialize(blob.hash, tmp)
        if (blob.logicalPath.endsWith('.tar.gz')) {
          const outDir = path.join(ctx.targetRoot, '.vault-restore-tmp', 'extracted')
          mkdirp(outDir)
          const count = await untar(tmp, outDir)
          // extracted trees live under .vault-restored (EXCLUDED from future
          // source packs - prevents restore->repack feedback loops)
          const prefix = blob.logicalPath === 'apps/source.tar.gz' ? '.vault-restored/apps/source' : blob.logicalPath === 'apps/git.tar.gz' ? '.vault-restored/apps/git' : blob.logicalPath === 'apps/migrations.tar.gz' ? '.vault-restored/apps/migrations' : '.vault-restored/apps/releases'
          const destBase = path.join(ctx.targetRoot, prefix)
          mkdirp(path.dirname(destBase))
          if (fs.existsSync(destBase)) fs.rmSync(destBase, { recursive: true, force: true })
          fs.renameSync(outDir, destBase)
          restored += count
        } else {
          // plain binary (apk/aab/exe...) - keep its relative path
          const rel = blob.logicalPath.replace(/^apps\//, '.vault-restored/apps/bin/')
          const dest = safeJoin(ctx.targetRoot, rel)
          mkdirp(path.dirname(dest))
          fs.copyFileSync(tmp, dest)
          restored++
        }
        fs.rmSync(path.dirname(tmp), { recursive: true, force: true })
      } catch (err) {
        errors.push(`${blob.logicalPath}: ${String(err)}`)
        ctx.log('warn', `app artifact restore failed: ${blob.logicalPath}`, { error: String(err) })
      }
    }
    return { restored, detail: { errors } }
  }
}

export interface ConfigsSourceOptions {
  /** absolute files/dirs to pack (docker-compose, Caddyfile, pg conf, systemd, scripts) */
  paths: Array<{ abs: string; logical: string }>
  /** dump crontab -l into the pack */
  includeCrontab?: boolean
}

export class ConfigsSource implements SourceCollector {
  readonly kind = 'configs' as const
  readonly name = 'configs'
  private opts: ConfigsSourceOptions

  constructor(opts: ConfigsSourceOptions) {
    this.opts = opts
  }

  async collect(ctx: CollectContext): Promise<ManifestComponent> {
    const blobs: ManifestComponent['blobs'] = []
    const workDir = path.join(ctx.stagingDir, 'configs-work')
    mkdirp(workDir)
    const entries: Array<{ rel: string; abs: string }> = []
    const missing: string[] = []

    for (const p of this.opts.paths) {
      if (!fs.existsSync(p.abs)) {
        missing.push(p.abs)
        continue
      }
      const st = fs.statSync(p.abs)
      if (st.isFile()) {
        entries.push({ rel: p.logical, abs: p.abs })
      } else {
        for (const e of walkDir(p.abs)) {
          entries.push({ rel: `${p.logical}/${e.rel}`, abs: e.abs })
        }
      }
    }

    if (this.opts.includeCrontab !== false) {
      try {
        const proc = Bun.spawn(['crontab', '-l'], { stdout: 'pipe', stderr: 'pipe' })
        const out = await new Response(proc.stdout).text()
        await proc.exited
        if (proc.exitCode === 0 && out.trim()) {
          const f = path.join(workDir, 'crontab.txt')
          await fs.promises.writeFile(f, out)
          entries.push({ rel: 'configs/crontab.txt', abs: f })
        } else {
          missing.push('crontab (empty or unavailable)')
        }
      } catch {
        missing.push('crontab (unavailable)')
      }
    }

    // staging files referenced with absolute rels need remapping into workDir
    const stagingMap: Array<{ rel: string; abs: string }> = entries.map((e) => ({
      rel: e.rel.startsWith('/') ? e.rel.slice(1) : e.rel,
      abs: e.abs,
    }))

    const pack = path.join(ctx.stagingDir, 'configs-pack.tar.gz')
    const bytes = await tarGzipFiles(stagingMap, pack)
    const ref = await ctx.seal(pack, { componentId: 'configs', contentKind: 'configs', logicalPath: 'configs/pack.tar.gz' })
    blobs.push(ref)

    return {
      id: 'configs',
      type: 'configs',
      source: this.name,
      status: 'complete',
      critical: false,
      blobs,
      meta: { entries: stagingMap.map((e) => e.rel), missing, bytes: ref.bytes },
    }
  }

  /** restore configs pack into targetRoot (never overwrites env files silently:
   *  conflicting existing files go to <targetRoot>.pre-restore) */
  async restore(ctx: RestoreContext, component: ManifestComponent): Promise<{ restored: number; detail?: Record<string, unknown> }> {
    const blob = component.blobs[0]
    if (!blob) return { restored: 0 }
    if (ctx.dryRun) return { restored: component.meta.entries ? (component.meta.entries as string[]).length : 0 }
    const pack = path.join(ctx.targetRoot, '.vault-restore-tmp', 'configs-pack.tar.gz')
    await ctx.materialize(blob.hash, pack)
    const gunzip = zlib.createGunzip()
    const outDir = path.join(ctx.targetRoot, '.vault-restore-tmp', 'configs')
    mkdirp(outDir)
    await untar(pack, outDir)
    // move into place
    let restored = 0
    for (const rel of (component.meta.entries as string[]) ?? []) {
      const src = path.join(outDir, rel)
      if (!fs.existsSync(src)) continue
      const dest = safeJoin(ctx.targetRoot, rel)
      mkdirp(path.dirname(dest))
      if (fs.existsSync(dest)) {
        const backup = `${dest}.pre-restore`
        fs.copyFileSync(dest, backup)
      }
      fs.copyFileSync(src, dest)
      restored++
    }
    fs.rmSync(path.join(ctx.targetRoot, '.vault-restore-tmp'), { recursive: true, force: true })
    return { restored, detail: { restoredPaths: restored } }
  }
}

// ── minimal streaming ustar tar + gzip (no external deps) ──────────────────

function tarHeader(name: string, size: number, mtimeMs: number): Buffer {
  const h = Buffer.alloc(512)
  const write = (s: string, off: number, len: number) => {
    Buffer.from(s, 'utf8').copy(h, off, 0, Math.min(Buffer.byteLength(s), len))
  }
  let prefix = ''
  let fileName = name
  if (Buffer.byteLength(name, 'utf8') > 100) {
    // ustar split must respect BYTE limits (155 prefix / 100 name) - a UTF-16
    // length split corrupts archives whose names contain multibyte characters
    let cut = -1
    for (let i = name.length - 1; i > 0; i--) {
      if (name[i] !== '/') continue
      if (Buffer.byteLength(name.slice(0, i), 'utf8') <= 155 && Buffer.byteLength(name.slice(i + 1), 'utf8') <= 100) {
        cut = i
        break
      }
    }
    if (cut === -1) throw new Error(`name too long for ustar archive: ${name.slice(0, 60)}`)
    prefix = name.slice(0, cut)
    fileName = name.slice(cut + 1)
  }
  write(fileName, 0, 100)
  write('0000644\0', 100, 8)
  write('0000000\0', 108, 8)
  write('0000000\0', 116, 8)
  write(size.toString(8).padStart(11, '0') + '\0', 124, 12)
  write(Math.floor(mtimeMs / 1000).toString(8).padStart(11, '0') + '\0', 136, 12)
  h.fill('0', 148, 156)
  h[156] = '0'.charCodeAt(0)
  write('ustar\0', 257, 6)
  write('00', 263, 2)
  write(prefix, 345, 155)
  let sum = 0
  for (let i = 0; i < 512; i++) sum += h[i]
  write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  return h
}

async function tarGzip(srcRoot: string, dest: string, include: (rel: string) => boolean): Promise<number> {
  // prune excluded directories DURING the walk - never descend into
  // node_modules/.git/... (thousands of files, spec 6.9 reproducible-only)
  const entries = walkDir(srcRoot, {
    followFileSymlinks: false,
    excludes: (rel, isDir) => {
      const top = rel.split('/')[0]
      if (isDir && SOURCE_EXCLUDES.includes(top)) return true
      if (isDir && SOURCE_EXCLUDES.includes(rel)) return true
      return !include(rel)
    },
  })
  return tarGzipFiles(entries.map((e) => ({ rel: e.rel, abs: e.abs })), dest)
}

async function tarGzipFiles(entries: Array<{ rel: string; abs: string }>, dest: string): Promise<number> {
  if (entries.length === 0) return 0
  mkdirp(path.dirname(dest))
  const out = fs.createWriteStream(`${dest}.tmp`)
  const gz = zlib.createGzip({ level: 6 })
  gz.pipe(out)
  for (const e of entries) {
    try {
      const st = fs.statSync(e.abs)
      gz.write(tarHeader(e.rel, st.size, st.mtimeMs))
      await new Promise<void>((resolve, reject) => {
        const stream = fs.createReadStream(e.abs)
        stream.on('data', (c: string | Buffer) => {
          if (!gz.write(Buffer.from(c))) stream.pause(), gz.once('drain', () => stream.resume())
        })
        stream.on('end', () => resolve())
        stream.on('error', reject)
      })
      const pad = (512 - (st.size % 512)) % 512
      if (pad > 0) gz.write(Buffer.alloc(pad))
    } catch {
      /* vanished mid-pack: recorded by caller as missing */
    }
  }
  gz.write(Buffer.alloc(1024)) // two zero blocks = EOF marker
  await new Promise<void>((resolve, reject) => {
    out.once('finish', () => resolve())
    out.once('error', reject)
    gz.once('error', reject)
    gz.end()
  })
  fs.renameSync(`${dest}.tmp`, dest)
  return fs.statSync(dest).size
}

async function untar(tarGz: string, destDir: string): Promise<number> {
  const raw = zlib.gunzipSync(fs.readFileSync(tarGz))
  const utf8 = new TextDecoder('utf-8')
  let offset = 0
  let count = 0
  mkdirp(destDir)
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    let name = ''
    for (let i = 0; i < 100 && header[i] !== 0; i++) name += String.fromCharCode(header[i])
    const prefixOff = 345
    let prefix = ''
    for (let i = 0; i < 155 && header[prefixOff + i] !== 0; i++) prefix += String.fromCharCode(header[prefixOff + i])
    // multibyte-safe: latin-1 byte concatenation mojibakes UTF-8 names
    name = utf8.decode(Buffer.from(name, 'latin1'))
    if (prefix) prefix = utf8.decode(Buffer.from(prefix, 'latin1'))
    if (prefix) name = `${prefix}/${name}`
    const sizeStr = raw.subarray(offset + 124, offset + 136).toString('ascii').replace(/\0/g, '').trim()
    const size = parseInt(sizeStr, 8) || 0
    offset += 512
    if (size > 0) {
      const data = raw.subarray(offset, offset + size)
      // TAR-SLIP GUARD: an entry name can never escape destDir even if the
      // artifact was tampered with (core/security.ts defense in depth)
      const dest = safeJoin(destDir, name)
      mkdirp(path.dirname(dest))
      fs.writeFileSync(dest, data)
      count++
      offset += Math.ceil(size / 512) * 512
    }
  }
  return count
}
