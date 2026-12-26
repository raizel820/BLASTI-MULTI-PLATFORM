/**
 * Logs source (spec 5): 11 registered source types, packed per (type, date),
 * gzipped, secret-redacted, encrypted, isolated failures.
 *
 *  - New source types are CONFIG additions - the engine never changes (5.2).
 *  - Runtime logs (server/journald/docker/caddy/postgresql/api/web/...) are
 *    packed separately from security/audit logs with independent retention
 *    (5.4, 9.6: 30d ops vs 180d security/audit).
 *  - A failing log type NEVER fails the database/media components (5.8):
 *    failures + missing files are recorded in the component meta and appear
 *    in the backup report (5.9).
 *  - Redaction happens BEFORE packing and upload (5.7): passwords, tokens,
 *    api keys, bearer/authorization headers, connection strings.
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { walkDir, mkdirp } from '../core/util'
import { safeJoin } from '../core/security'
import type { CollectContext, ManifestComponent, RestoreContext, SourceCollector } from '../core/types'

export interface LogSourceSpec {
  /** absolute search paths (files or dirs) */
  paths: string[]
  /** filename patterns to include within paths */
  patterns?: string[]
  /** use journalctl for this type (journald) */
  journalctl?: { since?: string; until?: string }
}

export interface LogsSourceOptions {
  types: Record<string, LogSourceSpec>
  /** redaction on by default; disable ONLY for types proven secret-free */
  redact?: Record<string, boolean>
}

export const DEFAULT_LOG_TYPES: Record<string, LogSourceSpec> = {
  server: { paths: ['/var/log/syslog', '/var/log/messages'], patterns: ['syslog', 'messages', 'kern.log'] },
  journald: { paths: [], journalctl: { since: 'today' }, patterns: [] },
  docker: { paths: ['/var/lib/docker/containers'], patterns: ['*.log', '*.log.*'] },
  caddy: { paths: ['/var/log/caddy', '/var/log/caddy/*.log'], patterns: ['*.log'] },
  postgresql: { paths: ['/var/log/postgresql'], patterns: ['*.log'] },
  api: { paths: [], patterns: ['api-*.log', 'api.log'] }, // BLASTI api logs dir configured per deployment
  web: { paths: [], patterns: ['web-*.log'] },
  'android-diagnostics': { paths: [], patterns: ['android-diag-*.log'] },
  'windows-electron': { paths: [], patterns: ['electron-diag-*.log'] },
  security: { paths: ['/var/log/auth.log', '/var/log/secure'], patterns: ['auth.log', 'secure'] },
  audit: { paths: ['/var/log/audit'], patterns: ['audit.log', 'audit.log.*'] },
}

const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /("(?:password|passwd|pwd|secret|token|api_?key|access_?token|refresh_?token|client_?secret|authorization)"\s*[:=]\s*")[^"]*(")/gi, replacement: '$1[REDACTED]$2' },
  { re: /(password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi, replacement: '$1=[REDACTED]' },
  { re: /(bearer|authorization)\s*[:=]?\s*[\w.-]{16,}/gi, replacement: '$1 [REDACTED]' },
  { re: /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/gi, replacement: 'postgresql://[REDACTED]@' },
  { re: /mysql:\/\/[^:\s]+:[^@\s]+@/gi, replacement: 'mysql://[REDACTED]@' },
  { re: /mongodb(?:\+srv)?:\/\/[^:\s]+:[^@\s]+@/gi, replacement: 'mongodb://[REDACTED]@' },
  { re: /-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA )?PRIVATE KEY-----/g, replacement: '[REDACTED-KEY]' },
  { re: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, replacement: '[REDACTED-JWT]' },
]

export function redactText(text: string): string {
  let out = text
  for (const p of SECRET_PATTERNS) out = out.replace(p.re, p.replacement)
  return out
}

function fileMatches(relName: string, spec: LogSourceSpec): boolean {
  if (!spec.patterns || spec.patterns.length === 0) return true
  return spec.patterns.some((p) => {
    if (p.startsWith('*')) return relName.endsWith(p.slice(1)) || relName === p.slice(2)
    if (p.endsWith('*')) return relName.startsWith(p.slice(0, -1))
    return relName === p || relName.includes(p)
  })
}

/** derive yyyy-mm-dd from filename or mtime */
function dateOf(relName: string, mtimeMs: number): string {
  const m = relName.match(/(\d{4})-?(\d{2})-?(\d{2})/)
  if (m) return `${m[1]}-${m[2]}-${m[3]}`
  return new Date(mtimeMs).toISOString().slice(0, 10)
}

async function journalctlDump(spec: LogSourceSpec, destFile: string): Promise<number> {
  const args = ['--no-pager', '-o', 'short-iso']
  if (spec.journalctl?.since) args.push('--since', spec.journalctl.since)
  if (spec.journalctl?.until) args.push('--until', spec.journalctl.until)
  const proc = Bun.spawn(['journalctl', ...args], { stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(proc.stdout).text()
  await proc.exited
  if (proc.exitCode !== 0) throw new Error(`journalctl exited ${proc.exitCode}`)
  await fs.promises.writeFile(destFile, redactText(out), 'utf8')
  return Buffer.byteLength(out)
}

export class LogsSource implements SourceCollector {
  readonly kind = 'logs' as const
  readonly name: string // 'logs'
  private opts: LogsSourceOptions

  constructor(name: string, opts: LogsSourceOptions) {
    this.name = name
    this.opts = opts
  }

  async collect(ctx: CollectContext): Promise<ManifestComponent> {
    const blobs: ManifestComponent['blobs'] = []
    const failed: Array<{ type: string; error: string }> = []
    const missing: Array<{ type: string; detail: string }> = []
    const packed: Array<{ type: string; date: string; bytes: number; files: number }> = []
    const tmpRoot = path.join(ctx.stagingDir, 'logs-work')
    mkdirp(tmpRoot)

    for (const [type, spec] of Object.entries(this.opts.types)) {
      try {
        const perTypeTmp = path.join(tmpRoot, type)
        mkdirp(perTypeTmp)
        // group: date -> raw text parts
        const groups = new Map<string, string[]>()
        let collectedFiles = 0

        if (spec.journalctl) {
          try {
            const raw = path.join(perTypeTmp, 'journald.txt')
            await journalctlDump(spec, raw)
            const date = ctx.clockNow.toISOString().slice(0, 10)
            groups.set(date, [raw])
            collectedFiles++
          } catch (e) {
            // explicitly configured source that ERRORED -> failure (spec 5.8):
            // recorded, isolated, and surfaces as partial - not silent
            failed.push({ type, error: `journalctl failed: ${e instanceof Error ? e.message : String(e)}` })
          }
        }

        for (const p of spec.paths) {
          if (!fs.existsSync(p)) {
            missing.push({ type, detail: `path not present on this host: ${p}` })
            continue
          }
          const st = fs.statSync(p)
          if (st.isFile()) {
            if (!fileMatches(path.basename(p), spec)) continue
            const date = dateOf(path.basename(p), st.mtimeMs)
            ;(groups.get(date) ?? groups.set(date, []).get(date)!).push(p)
            collectedFiles++
            continue
          }
          const entries = walkDir(p, { followFileSymlinks: false })
          for (const entry of entries) {
            if (!fileMatches(entry.rel, spec)) continue
            const date = dateOf(path.basename(entry.rel), entry.mtimeMs)
            ;(groups.get(date) ?? groups.set(date, []).get(date)!).push(entry.abs)
            collectedFiles++
          }
        }

        if (collectedFiles === 0 && groups.size === 0 && !failed.some((f) => f.type === type)) {
          if (!missing.some((m) => m.type === type)) missing.push({ type, detail: 'no log files found (path configured but empty)' })
          continue
        }

        const redact = this.opts.redact?.[type] ?? true
        for (const [date, files] of [...groups.entries()].sort()) {
          const packFile = path.join(perTypeTmp, `${date}.pack`)
          let bytes = 0
          if (files.length === 1) {
            // single file: read, redact, gzip directly (logs are bounded by day)
            const text = await fs.promises.readFile(files[0], 'utf8')
            const cleaned = redact ? redactText(text) : text
            const gz = zlib.gzipSync(Buffer.from(cleaned, 'utf8'), { level: 6 })
            fs.writeFileSync(packFile, gz)
            bytes = gz.length
          } else {
            const out = fs.createWriteStream(packFile)
            const gz = zlib.createGzip({ level: 6 })
            gz.pipe(out)
            for (const f of files) {
              const text = await fs.promises.readFile(f, 'utf8')
              gz.write(redact ? redactText(text) : text)
            }
            await new Promise<void>((resolve, reject) => {
              out.once('finish', resolve)
              out.once('error', reject)
              gz.end()
            })
            bytes = fs.statSync(packFile).size
          }
          const ref = await ctx.seal(packFile, {
            componentId: `logs:${type}`,
            contentKind: 'logs',
            logicalPath: `logs/${type}/${date}.pack.gz`,
          })
          blobs.push(ref)
          packed.push({ type, date, bytes, files: files.length })
        }
      } catch (err) {
        // FAILURE ISOLATION: a broken log type never aborts the snapshot
        failed.push({ type, error: err instanceof Error ? err.message : String(err) })
        ctx.log('warn', `log source failed (isolated, snapshot continues): ${type}`, {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const status: ManifestComponent['status'] = failed.length > 0 ? 'partial' : 'complete'
    return {
      id: 'logs',
      type: 'logs',
      source: this.name,
      status,
      critical: false, // spec 5.8
      blobs,
      meta: { packed, missing, failed, types: Object.keys(this.opts.types) },
    }
  }

  /** restore log packs into <targetRoot>/logs/<type>/<date>.log (spec 12.4) */
  async restore(ctx: RestoreContext, component: ManifestComponent): Promise<{ restored: number; detail?: Record<string, unknown> }> {
    let restored = 0
    for (const blob of component.blobs) {
      if (!blob.logicalPath) continue
      // logicalPath: logs/<type>/<date>.pack.gz
      const m = blob.logicalPath.match(/^logs\/([a-z0-9-]+)\/(\d{4}-\d{2}-\d{2})\.pack\.gz$/)
      if (!m) continue
      const [, type, date] = m
      if (ctx.dryRun) {
        restored++
        continue
      }
      try {
        const tmp = path.join(ctx.targetRoot, '.vault-restore-tmp', `${type}-${date}.pack`)
        await ctx.materialize(blob.hash, tmp)
        const destDir = path.join(ctx.targetRoot, 'logs', type)
        mkdirp(destDir)
        const text = zlib.gunzipSync(fs.readFileSync(tmp)).toString('utf8')
        await fs.promises.writeFile(path.join(destDir, `${date}.log`), text)
        fs.rmSync(path.dirname(tmp), { recursive: true, force: true })
        restored++
      } catch (err) {
        ctx.log('warn', `log pack restore failed: ${blob.logicalPath}`, { error: String(err) })
      }
    }
    return { restored, detail: { restoredPacks: restored } }
  }
}
